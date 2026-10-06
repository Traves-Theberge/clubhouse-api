import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClient } from './client.mjs';
import { compileContract, loadSpecification } from './contract.mjs';
import { createAudioRuntime } from './audio-runtime.mjs';
import { acquireLocalLease } from './rate-limit.mjs';
import { AudioRuntimeError } from './audio/media-engine.mjs';
import { AUDIO_POLICY_FILE, MAX_AUDIO_BYTES, AudioPolicyError, detectAudioMime, loadAudioPolicy, readApprovedAudio, requireAudioGrant } from './audio-policy.mjs';
import { actionableError } from './errors.mjs';
import { createLocalTranscriber, TranscriptionError } from './transcription.mjs';

const MAX_RECEIVE_BYTES = 160000;
const MAX_RECEIVE_EVENTS = 128;
const MIME_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/mp4']);
const closedObject = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((field) => fields.includes(field));
const boundedDuration = (value, maximum = 30000) => Number.isInteger(value) && value >= 1 && value <= maximum;
function success(data) { return { ok: true, status: null, data, error: null }; }
function failure(code, message, details = {}) { return { ok: false, status: null, data: null, error: actionableError(code, message, details) }; }

export async function createAudioService({
  policyFile = AUDIO_POLICY_FILE,
  audioLockDir = join(homedir(), '.clubhouse-ai', 'audio-connection.lock'),
  now = Date.now,
  createRuntime = createAudioRuntime,
  createApiClient = createClient,
  createTranscriber = createLocalTranscriber,
  ...clientOptions
} = {}) {
  let channel = null, lease = null, privateJoin = null, transcriber = null, transcriberPromise = null;
  let membership = 'none', remoteLeaveConfirmed = true, epoch = 0, publishingEpoch = 0;
  let connecting = false, stopping = null, monitor = null, heartbeat = null, closed = false;
  let publishingFile = null, pendingPublication = null, activeReceiver = null;
  let lastError = null, lastTransportEvent = null, leaveFailure = null, leaveCleanupTried = false;
  if (createApiClient === createClient && clientOptions.operations === undefined && clientOptions.spec === undefined) {
    clientOptions.operations = compileContract(await loadSpecification());
  }
  const api = createApiClient({ ...clientOptions, now, enableWrites: true, onPrivateResult(id, data) { if (id === 'join_channel') privateJoin = data; } });
  const runtime = createRuntime({
    onPermissionRevoked() { publishingEpoch++; publishingFile = null; lastTransportEvent = 'stage-permission-revoked'; },
    onDisconnected({ reason } = {}) {
      lastTransportEvent = ['control-disconnected', 'browser-closed', 'rtc-disconnected', 'rtc-reconnecting', 'rtc-uid-banned', 'rtc-token-expired', 'receive-failed'].includes(reason) ? reason : 'transport-disconnected';
      void disconnectLocal(lastTransportEvent);
    },
  });
  const policy = () => loadAudioPolicy({ policyFile, now });
  function state() {
    const media = runtime.state();
    return {
      channel, membership, remoteLeaveConfirmed, connecting,
      connected: media.connected === true, publishing: media.publishing === true,
      source: ['agent', 'file', 'microphone'].includes(media.source) ? media.source : null,
      canPublish: media.canPublish === true,
      permissionState: ['disconnected', 'audience', 'speaker', 'reconnect-required'].includes(media.permissionState) ? media.permissionState : 'disconnected',
      remoteAudioUsers: Array.isArray(media.remoteAudioUsers) ? media.remoteAudioUsers.filter(Number.isSafeInteger) : [],
      lastError, lastTransportEvent, leaveFailure,
      transcription: transcriber?.state() ?? null,
    };
  }
  function fail(operationId, code, message, options = {}) {
    return failure(code, message, {
      operationId, context: state(),
      mutatesRemote: ['connect', 'disconnect', 'close', 'publishAgent', 'publishFile', 'publishMicrophone'].includes(operationId),
      ...options,
    });
  }
  function describeError(operationId, error, options = {}) {
    const known = error instanceof AudioPolicyError || error instanceof AudioRuntimeError || error instanceof TranscriptionError;
    const diagnostics = error instanceof AudioRuntimeError ? error.diagnostics : undefined;
    const beforePublishing = diagnostics && ['decode-file', 'create-file-track', 'decode-agent', 'create-agent-track', 'open-microphone', 'host-role'].includes(diagnostics.phase);
    return fail(operationId, known ? error.code : 'AUDIO_RUNTIME_ERROR',
      known ? error.message : 'A private audio runtime exception was withheld. Inspect sanitized state and recovery steps; no automatic retry occurred.',
      { ...options, runtimeDiagnostics: diagnostics,
        ...(beforePublishing ? { remoteOutcome: 'not_published', mutationMayHaveCompleted: false } : {}) });
  }
  function invalidInput(operationId) {
    return fail(operationId, 'INVALID_INPUT', 'Arguments do not match the direct audio operation. No media or HTTP action was attempted.', { phase: 'validation' });
  }
  async function recognizer() {
    if (!transcriberPromise) {
      transcriberPromise = Promise.resolve().then(createTranscriber).then(async (created) => {
        transcriber = created;
        if (closed) await created.close();
        return created;
      });
    }
    return transcriberPromise;
  }
  async function cancelRecognition() {
    try {
      if (transcriberPromise) await (await transcriberPromise).cancel();
    } catch { lastError = 'TRANSCRIPTION_WORKER_FAILED'; }
  }
  async function release() {
    if (!lease || connecting) return;
    const owned = lease; lease = null;
    const result = await owned.release();
    if (!result.ok) lastError = 'RATE_POLICY_INVALID';
  }
  function clearTimers() { clearInterval(monitor); clearInterval(heartbeat); monitor = null; heartbeat = null; }
  async function disconnectLocal(reason = 'operator-disconnected') {
    epoch++; publishingEpoch++; publishingFile = null; clearTimers();
    const receivingCleanup = activeReceiver?.finish(new AudioPolicyError('AUDIO_CANCELLED', 'Receiving was cancelled by disconnect or grant revocation; queued audio and text were withheld.'));
    if (stopping) return stopping;
    stopping = (async () => {
      await Promise.all([
        runtime.disconnect().catch(() => { lastError = 'AUDIO_DISCONNECT_FAILED'; }),
        receivingCleanup ?? cancelRecognition(),
      ]);
      const localAudioStopped = !runtime.state().publishing && !runtime.state().connected;
      if (channel && !connecting && (!leaveCleanupTried || reason === 'operator-disconnected')) {
        leaveCleanupTried = true;
        const result = await api.call('leave_channel', { channel });
        remoteLeaveConfirmed = result.ok;
        leaveFailure = result.ok ? null : {
          code: result.error?.code ?? 'REMOTE_LEAVE_UNCONFIRMED', httpStatus: result.status,
          requestAttempted: result.error?.details?.requestAttempted ?? result.status !== null,
          retryAfterMs: result.error?.details?.retryAfterMs ?? null,
        };
        membership = result.ok ? 'none' : 'unknown';
        if (result.ok) channel = null;
        else lastError = result.error?.code ?? 'REMOTE_LEAVE_UNCONFIRMED';
      } else if (channel && connecting) {
        membership = 'unknown'; remoteLeaveConfirmed = false;
        leaveFailure = { code: 'JOIN_IN_PROGRESS', httpStatus: null, requestAttempted: false, retryAfterMs: null };
      }
      if (localAudioStopped) await release();
      return { ...state(), reason, localAudioStopped };
    })();
    try { return await stopping; } finally { stopping = null; }
  }
  async function checkGrant(permission) {
    if (closed || !channel || !runtime.state().connected) throw new AudioPolicyError('AUDIO_NOT_CONNECTED', 'Connect an approved private room first.');
    const current = await policy();
    if (permission !== 'receive') requireAudioGrant(current, channel, 'receive', now);
    requireAudioGrant(current, channel, permission, now);
    return current;
  }
  function ensureCurrent(ticket, publishTicket) {
    if (ticket !== epoch || publishTicket !== publishingEpoch || !runtime.state().connected) throw new AudioPolicyError('AUDIO_CANCELLED', 'The audio operation was cancelled before publication completed.');
  }
  function ensureReceiving(ticket) {
    if (ticket !== epoch || !runtime.state().connected || closed) throw new AudioPolicyError('AUDIO_CANCELLED', 'Receiving was cancelled; no queued audio or text is returned.');
  }
  function requireStage() {
    if (!runtime.state().canPublish) throw new AudioPolicyError('AUDIO_PERMISSION_REQUIRED', 'Current server stage permission and connected control transport are required; an invitation is not permission.');
  }
  function startTimers() {
    let checking = false, pinging = false;
    monitor = setInterval(async () => {
      if (checking) return;
      checking = true;
      const ticket = epoch;
      try {
        const current = await checkGrant('receive');
        if (ticket !== epoch) return;
        const grant = requireAudioGrant(current, channel, null, now);
        if (((runtime.state().source === 'microphone' || pendingPublication === 'microphone') && !grant.microphone)
          || ((runtime.state().source === 'agent' || pendingPublication === 'agent') && grant.agentAudio !== true)
          || (publishingFile && (!grant.fileIds.includes(publishingFile.id) || !current.files.some((file) => file.id === publishingFile.id && file.sha256 === publishingFile.sha256)))) {
          publishingEpoch++; publishingFile = null; await runtime.stopPublishing();
        }
      } catch { if (ticket === epoch) await disconnectLocal('operator-grant-revoked'); }
      finally { checking = false; }
    }, 1000);
    monitor.unref?.();
    heartbeat = setInterval(async () => {
      if (pinging) return;
      pinging = true;
      const ticket = epoch;
      try {
        await checkGrant('receive');
        if (ticket !== epoch) return;
        const result = await api.call('active_ping', { channel });
        if (ticket === epoch && !result.ok) { lastError = result.error?.code ?? 'PRESENCE_FAILED'; await disconnectLocal('presence-unconfirmed'); }
      } catch { if (ticket === epoch) await disconnectLocal('presence-unconfirmed'); }
      finally { pinging = false; }
    }, 45000);
    heartbeat.unref?.();
  }
  async function connect(args) {
    if (!closedObject(args, ['channel']) || typeof args.channel !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(args.channel)) return invalidInput('connect');
    if (closed) return fail('connect', 'AUDIO_CANCELLED', 'This audio service has been closed.');
    if (connecting || stopping || channel || runtime.state().connected || runtime.state().publishing) return fail('connect', 'AUDIO_BUSY', 'Disconnect existing or unconfirmed room membership and local media before connecting again.');
    connecting = true;
    const target = args.channel, ticket = ++epoch;
    let joinAttempted = false, phase = 'operator-authorization', observedVisibilityType = 'unobserved';
    try {
      requireAudioGrant(await policy(), target, 'receive', now);
      phase = 'identity';
      const me = await api.call('me', {});
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled before joining.');
      if (!me.ok) return me;
      const userId = me.data?.user_profile?.user_id;
      if (!Number.isSafeInteger(userId) || userId < 1 || userId > 4294967295) throw new AudioPolicyError('IDENTITY_REQUIRED', 'The fresh authenticated me response did not provide a valid numeric user identity.');
      requireAudioGrant(await policy(), target, 'receive', now);
      phase = 'audio-ownership';
      const owned = await acquireLocalLease({ lockDir: audioLockDir });
      if (!owned.ok) return fail('connect', owned.code, owned.message, { phase, retryAfterMs: owned.retryAfterMs });
      lease = owned.lease;
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled before joining.');
      channel = target; membership = 'joining'; remoteLeaveConfirmed = false;
      privateJoin = null; lastTransportEvent = null; leaveFailure = null; leaveCleanupTried = false;
      phase = 'http-join';
      const result = await api.call('join_channel', { channel: target });
      joinAttempted = result.error?.details?.requestAttempted ?? (result.ok || result.status !== null || ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'CLIENT_ERROR', 'RATE_POLICY_INVALID'].includes(result.error?.code));
      if (!result.ok) {
        membership = joinAttempted ? 'unknown' : 'none';
        if (!joinAttempted) { channel = null; remoteLeaveConfirmed = true; }
        else { connecting = false; await disconnectLocal('connection-failed'); }
        return { ...result, error: result.error ? { ...result.error, details: { ...result.error.details, context: { ...result.error.details?.context, audioConnection: state() } } } : null };
      }
      membership = 'joined'; phase = 'join-response-contract';
      const joined = privateJoin; privateJoin = null;
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled; no audio is started.');
      requireAudioGrant(await policy(), target, 'receive', now);
      const visibilityType = joined?.privacy_settings?.type;
      observedVisibilityType = ['dm', 'house', 'friend', 'friend_of_friend', 'public', 'social', 'closed', 'club'].includes(visibilityType) ? visibilityType : 'unknown';
      if (!joined || joined.is_private !== true || joined.is_public_room === true || visibilityType !== 'dm' || joined.channel !== target) throw new AudioPolicyError('PRIVATE_ROOM_UNVERIFIED', 'The exact approved room must report privacy_settings.type="dm", is_private=true and no public-room assertion. Broader or missing visibility metadata is not accepted.');
      if (typeof joined.token !== 'string' || !joined.token || typeof joined.pubnub_token !== 'string' || !joined.pubnub_token || !Array.isArray(joined.users) || joined.users.length > 1000 || !joined.users.some((user) => user.user_id === userId)) throw new AudioPolicyError('AUDIO_JOIN_CONTRACT_UNKNOWN', 'The authenticated join did not provide the verified RTC/control contract and current identity. No audio is started.');
      phase = 'rtc-connection';
      await runtime.connect({ channel: target, userId, rtcToken: joined.token, pubnubToken: joined.pubnub_token, initialUsers: joined.users });
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled; no audio is started.');
      requireAudioGrant(await policy(), target, 'receive', now);
      startTimers();
      return success(state());
    } catch (error) {
      connecting = false;
      await disconnectLocal('connection-failed');
      return describeError('connect', error, {
        phase, requestAttempted: joinAttempted,
        ...(phase === 'join-response-contract' ? { context: { ...state(), requiredVisibilityType: 'dm', observedVisibilityType } } : {}),
      });
    } finally {
      privateJoin = null; connecting = false;
      if (!runtime.state().connected && !runtime.state().publishing) await release();
    }
  }
  async function status() {
    try {
      const current = await policy();
      return success({ ...state(), grants: current.grants.filter((grant) => grant.expiresAt > now()).map(({ channel, expiresAt, receive, microphone, agentAudio, fileIds }) => ({ channel, expiresAt, receive, microphone, agentAudio: agentAudio === true, fileIds })) });
    } catch (error) { return describeError('status', error); }
  }
  async function publish(source, args) {
    const operationId = { agent: 'publishAgent', file: 'publishFile', microphone: 'publishMicrophone' }[source];
    const fields = { agent: ['bytes', 'mimeType', 'maxDurationMs'], file: ['fileId', 'maxDurationMs'], microphone: ['maxDurationMs'] }[source];
    if (!closedObject(args, fields) || !boundedDuration(args.maxDurationMs)
      || (source === 'agent' && (!(args.bytes instanceof Uint8Array) || !MIME_TYPES.has(args.mimeType)))
      || (source === 'file' && (typeof args.fileId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(args.fileId)))) return invalidInput(operationId);
    if (pendingPublication) return fail(operationId, 'AUDIO_BUSY', 'Another source publication is still pending.');
    pendingPublication = source;
    const ticket = epoch, publishTicket = publishingEpoch;
    const permission = source === 'file' ? `file:${args.fileId}` : source;
    let requestAttempted = false, phase = 'audio-precondition';
    try {
      const current = await checkGrant(permission); ensureCurrent(ticket, publishTicket);
      let bytes, mimeType, file;
      if (source === 'agent') {
        phase = 'agent-audio-validation';
        if (args.bytes.byteLength < 12 || args.bytes.byteLength > MAX_AUDIO_BYTES) throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio must contain a supported audio container of at most 8 MiB.');
        // The caller retains its array; publication uses a bounded immutable snapshot.
        bytes = Buffer.from(args.bytes); mimeType = args.mimeType;
        let detected;
        try { detected = detectAudioMime(bytes); } catch (error) {
          if (!(error instanceof AudioPolicyError)) throw error;
          throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio must have a supported WAV, MP3, Ogg, WebM or MP4 container header.');
        }
        if (detected !== mimeType) throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio container bytes must match mimeType.');
      } else if (source === 'file') {
        phase = 'file-validation';
        file = current.files.find((entry) => entry.id === args.fileId);
        bytes = await readApprovedAudio(file); mimeType = file.mimeType;
      }
      const renewed = await checkGrant(permission); ensureCurrent(ticket, publishTicket);
      if (file && !renewed.files.some((entry) => entry.id === file.id && entry.sha256 === file.sha256 && entry.path === file.path && entry.mimeType === file.mimeType)) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'File approval changed before publication.');
      requireStage();
      publishingFile = file ? { id: file.id, sha256: file.sha256 } : null;
      phase = `${source}-publication`; requestAttempted = true;
      try {
        if (source === 'agent') await runtime.publishAgent({ bytes, mimeType, maxDurationMs: args.maxDurationMs });
        else if (source === 'file') await runtime.publishFile({ bytes, mimeType, maxDurationMs: args.maxDurationMs });
        else await runtime.publishMicrophone({ maxDurationMs: args.maxDurationMs });
        const latest = await checkGrant(permission); ensureCurrent(ticket, publishTicket); requireStage();
        if (file && !latest.files.some((entry) => entry.id === file.id && entry.sha256 === file.sha256 && entry.path === file.path && entry.mimeType === file.mimeType)) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'File approval changed during publication.');
      } catch (error) {
        publishingEpoch++; publishingFile = null;
        await runtime.stopPublishing();
        throw error;
      }
      return success(state());
    } catch (error) { return describeError(operationId, error, { phase, requestAttempted }); }
    finally { pendingPublication = null; }
  }
  function receive(args = {}) {
    const valid = closedObject(args, ['transcribe', 'chunkDurationMs'])
      && (args.transcribe === undefined || typeof args.transcribe === 'boolean')
      && (args.chunkDurationMs === undefined || boundedDuration(args.chunkDurationMs, 5000));
    const transcribe = valid && args.transcribe !== false, chunkBytes = valid ? (args.chunkDurationMs ?? 5000) * 32 : 0;
    const ticket = epoch;
    let started = false, ended = false, cleanup = null, timer = null, draining = null, reading = false, wake = null;
    let queue = [], queuedBytes = 0, offsetBytes = 0, recognitionBusy = false;
    let accumulation = null, accumulatedBytes = 0, chunkStartMs = 0, chunkOpenedAt = 0;
    const receiver = { finish };
    const current = () => !ended && activeReceiver === receiver && ticket === epoch && !closed;
    function notify() { const resolve = wake; wake = null; resolve?.(); }
    function finish(error = null) {
      if (ended) return cleanup ?? Promise.resolve();
      ended = true; clearInterval(timer); timer = null;
      queue = error ? [{ type: 'error', error: describeError('receive', error, { phase: 'audio-receive' }).error }] : [];
      queuedBytes = 0; accumulation = null; accumulatedBytes = 0;
      notify();
      if (activeReceiver !== receiver) return Promise.resolve();
      cleanup = Promise.all([cancelRecognition(), draining?.catch(() => {})]).then(() => {
        if (activeReceiver === receiver) activeReceiver = null;
      });
      return cleanup;
    }
    function enqueue(event) {
      if (!current()) return;
      const bytes = event.type === 'audio' ? event.pcm.byteLength : 0;
      if (queuedBytes + bytes > MAX_RECEIVE_BYTES || queue.length >= MAX_RECEIVE_EVENTS) {
        void finish(new AudioPolicyError('AUDIO_RECEIVE_OVERFLOW', 'The receive consumer fell behind the bounded event queue. Queued audio and text were withheld.'));
        return;
      }
      queue.push(event); queuedBytes += bytes; notify();
    }
    async function recognize(pcm, startMs) {
      try {
        const worker = await recognizer();
        if (!current()) return;
        const recognized = await worker.transcribe({ pcm, sampleRate: 16000, channels: 1 });
        if (!current()) return;
        await checkGrant('receive'); ensureReceiving(ticket);
        if (!current()) return;
        enqueue({ type: 'transcript', backend: recognized.backend, model: recognized.model, language: recognized.language,
          text: recognized.text, segments: recognized.segments.map((segment) => ({ ...segment, startMs: segment.startMs + startMs, endMs: segment.endMs + startMs })),
          timestampOrigin: 'receive-stream', startMs, durationMs: pcm.byteLength / 32 });
      } catch (error) {
        if (!current()) return;
        try { await checkGrant('receive'); ensureReceiving(ticket); }
        catch (revoked) { void finish(revoked); if (ticket === epoch) void disconnectLocal('operator-grant-revoked'); return; }
        enqueue({ type: 'error', error: describeError('receive', error, { phase: 'local-transcription' }).error });
      } finally { recognitionBusy = false; }
    }
    function flushAggregation() {
      if (!accumulatedBytes || !current()) return;
      if (recognitionBusy) enqueue({ type: 'transcription-gap', startMs: chunkStartMs, durationMs: accumulatedBytes / 32, reason: 'busy' });
      else {
        recognitionBusy = true;
        const captured = accumulation.subarray(0, accumulatedBytes);
        accumulation = Buffer.allocUnsafe(chunkBytes);
        void recognize(captured, chunkStartMs);
      }
      accumulatedBytes = 0;
    }
    function aggregate(pcm, startMs) {
      let consumed = 0;
      while (consumed < pcm.byteLength && current()) {
        if (!accumulatedBytes) { chunkStartMs = startMs + consumed / 32; chunkOpenedAt = now(); }
        const count = Math.min(chunkBytes - accumulatedBytes, pcm.byteLength - consumed);
        accumulation.set(pcm.subarray(consumed, consumed + count), accumulatedBytes);
        accumulatedBytes += count; consumed += count;
        if (accumulatedBytes === chunkBytes) flushAggregation();
      }
    }
    async function drain() {
      try {
        await checkGrant('receive'); ensureReceiving(ticket);
        if (!current()) return;
        const frames = await runtime.readFrames({ maxDurationMs: 5000 });
        if (!current()) return;
        await checkGrant('receive'); ensureReceiving(ticket);
        if (!current()) return;
        if (!frames || typeof frames !== 'object') throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned an invalid PCM frame.');
        if (frames.droppedDurationMs !== undefined && (!Number.isFinite(frames.droppedDurationMs) || frames.droppedDurationMs < 0)) throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned an invalid receive-overflow counter.');
        if (frames.droppedDurationMs > 0) throw new AudioPolicyError('AUDIO_RECEIVE_OVERFLOW', 'The browser receive buffer overflowed. No discontinuous audio is emitted.');
        if (frames.available === false) {
          if (transcribe && accumulatedBytes && now() - chunkOpenedAt >= chunkBytes / 32) flushAggregation();
          return;
        }
        if (frames.available !== true || frames.format !== 'pcm16' || frames.sampleRate !== 16000 || frames.channels !== 1 || typeof frames.data !== 'string' || frames.data.length > Math.ceil(MAX_RECEIVE_BYTES / 3) * 4 || frames.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(frames.data)) throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned invalid bounded PCM.');
        const pcm = Buffer.from(frames.data, 'base64');
        if (!pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > MAX_RECEIVE_BYTES || pcm.toString('base64') !== frames.data) throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned invalid bounded PCM.');
        const startMs = offsetBytes / 32;
        // Recognition owns its PCM before a consumer can mutate the yielded array.
        if (transcribe) {
          aggregate(pcm, startMs);
          if (accumulatedBytes && now() - chunkOpenedAt >= chunkBytes / 32) flushAggregation();
        }
        if (!current()) return;
        offsetBytes += pcm.byteLength;
        enqueue({ type: 'audio', pcm, format: 'pcm16', sampleRate: 16000, channels: 1, startMs, durationMs: pcm.byteLength / 32 });
      } catch (error) {
        if (!current()) return;
        void finish(error);
        if (error instanceof AudioPolicyError && ['AUDIO_NOT_AUTHORIZED', 'AUDIO_POLICY_INVALID', 'AUDIO_NOT_CONNECTED'].includes(error.code) && ticket === epoch) void disconnectLocal('operator-grant-revoked');
      }
    }
    function scheduleDrain() {
      if (!current() || draining) return;
      draining = drain().finally(() => { draining = null; });
    }
    const iterator = {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (reading) return { done: false, value: { type: 'error', error: fail('receive', 'AUDIO_RECEIVE_BUSY', 'Only one consumer may await this receive iterator at a time.').error } };
        reading = true;
        try {
          if (!started && !ended) {
            started = true;
            if (!valid) void finish(new AudioPolicyError('INVALID_INPUT', 'receive accepts only transcribe and a finite integer chunkDurationMs from 1 to 5000.'));
            else if (activeReceiver) void finish(new AudioPolicyError('AUDIO_RECEIVE_BUSY', 'Another receive iterator owns this stream. Return or cancel it before receiving again.'));
            else {
              activeReceiver = receiver;
              if (transcribe) accumulation = Buffer.allocUnsafe(chunkBytes);
              timer = setInterval(scheduleDrain, 100); timer.unref?.();
              scheduleDrain();
            }
          }
          while (true) {
            if (queue.length) {
              if (!ended) {
                try { await checkGrant('receive'); ensureReceiving(ticket); }
                catch (error) { void finish(error); if (ticket === epoch) void disconnectLocal('operator-grant-revoked'); }
              }
              if (!queue.length) continue;
              const value = queue.shift();
              if (value.type === 'audio') queuedBytes -= value.pcm.byteLength;
              return { done: false, value };
            }
            if (ended) return { done: true, value: undefined };
            await new Promise((resolve) => { wake = resolve; });
          }
        } finally { reading = false; }
      },
      async return() { const pending = finish(); queue = []; queuedBytes = 0; await pending; return { done: true, value: undefined }; },
      async throw(error) { const pending = finish(); queue = []; queuedBytes = 0; await pending; throw error; },
    };
    return iterator;
  }
  async function disconnectResult(operationId, reason) {
    try {
      const disconnected = await disconnectLocal(reason);
      if (!disconnected.localAudioStopped) return fail(operationId, 'AUDIO_DISCONNECT_FAILED', 'Local audio shutdown could not be confirmed. Close the isolated audio browser and check the physical microphone.', { phase: 'local-audio-shutdown', context: disconnected });
      if (!disconnected.remoteLeaveConfirmed) return fail(operationId, 'REMOTE_LEAVE_UNCONFIRMED', 'Local audio stopped, but room leave is unconfirmed. No automatic leave retry occurred.', { phase: 'remote-leave', requestAttempted: leaveFailure?.requestAttempted ?? false, retryAfterMs: leaveFailure?.retryAfterMs });
      return success(disconnected);
    } catch (error) { return describeError(operationId, error, { phase: 'audio-disconnect' }); }
  }
  return {
    state, status, connect, receive,
    publishAgent: (args) => publish('agent', args),
    publishFile: (args) => publish('file', args),
    publishMicrophone: (args) => publish('microphone', args),
    async stopPublishing() {
      publishingEpoch++; publishingFile = null;
      try { await runtime.stopPublishing(); return success(state()); }
      catch (error) { return describeError('stopPublishing', error, { phase: 'local-publication-stop' }); }
    },
    disconnect: () => disconnectResult('disconnect', 'operator-disconnected'),
    async close() {
      closed = true;
      const result = await disconnectResult('close', 'service-shutdown');
      try { if (transcriberPromise) await (await transcriberPromise).close(); }
      catch (error) { return describeError('close', error, { phase: 'local-transcription-shutdown' }); }
      return result;
    },
  };
}
