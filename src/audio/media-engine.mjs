import { PcmRing, SAMPLE_RATE } from './pcm.mjs';

const MESSAGES = Object.freeze({
  INVALID_AUDIO_INPUT: 'Audio input is invalid or exceeds its finite size or duration limit.',
  AUDIO_NOT_CONNECTED: 'Audio is not connected. Explicitly reconnect before continuing.',
  AUDIO_PERMISSION_REQUIRED: 'The current room stage does not authorize publishing.',
  AUDIO_BUSY: 'An audio source is already active or starting.',
  AUDIO_CANCELLED: 'Audio start was cancelled; no source remains active.',
  AUDIO_CONNECT_FAILED: 'Audio connection failed. Explicitly disconnect and reconnect.',
  AUDIO_PUBLISH_FAILED: 'Audio publishing failed; audio resources have been released.',
  AUDIO_NO_FRAMES: 'No received audio frames are available.',
  AUDIO_RECEIVE_FAILED: 'Audio receive processing failed. Explicitly reconnect.',
  AUDIO_STOP_FAILED: 'Audio transport could not confirm shutdown. The local audio source is closed.',
});
const COMPONENTS = new Set(['agora', 'pubnub', 'browser-bridge', 'microphone', 'file', 'agent', 'receive']);
const PHASES = new Set(['create-client', 'receive-setup', 'audience-role', 'rtc-join', 'decode-file', 'create-file-track', 'start-file', 'decode-agent', 'create-agent-track', 'start-agent', 'open-microphone', 'host-role', 'publish-track', 'control-subscribe', 'bridge-startup', 'readFrames', 'stopPublishing', 'disconnect', 'connect', 'publishFile', 'publishAgent', 'publishMicrophone']);
const REASONS = new Set(['microphone-permission-denied', 'microphone-not-found', 'microphone-not-readable', 'file-decode-failed', 'file-duration-exceeds-limit', 'agent-decode-failed', 'agent-duration-exceeds-limit', 'rtc-uid-conflict', 'rtc-token-expired', 'network-failed', 'not-supported', 'control-subscription-failed']);
const BROWSER_ERRORS = new Set(['NotAllowedError', 'NotFoundError', 'NotReadableError', 'NotSupportedError', 'EncodingError', 'AbortError']);
const SDK_CODES = new Set(['PERMISSION_DENIED', 'DEVICE_NOT_FOUND', 'NOT_READABLE', 'UID_CONFLICT', 'TOKEN_EXPIRE', 'NETWORK_ERROR', 'NETWORK_TIMEOUT', 'NOT_SUPPORTED']);
function sanitizedDiagnostics(value = {}) {
  const result = {};
  if (COMPONENTS.has(value.component)) result.component = value.component;
  if (PHASES.has(value.phase)) result.phase = value.phase;
  if (REASONS.has(value.reason)) result.reason = value.reason;
  if (BROWSER_ERRORS.has(value.browserError)) result.browserError = value.browserError;
  if (SDK_CODES.has(value.sdkCode)) result.sdkCode = value.sdkCode;
  for (const key of ['maxDurationMs', 'decodedDurationMs']) if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= Number.MAX_SAFE_INTEGER) result[key] = value[key];
  return result;
}
export class AudioRuntimeError extends Error {
  constructor(code, diagnostics = {}) {
    super(MESSAGES[code] ?? MESSAGES.AUDIO_CONNECT_FAILED);
    this.name = 'AudioRuntimeError';
    this.code = Object.hasOwn(MESSAGES, code) ? code : 'AUDIO_CONNECT_FAILED';
    this.diagnostics = sanitizedDiagnostics(diagnostics);
  }
}
export function safeAudioError(error, fallback = 'AUDIO_CONNECT_FAILED', diagnostics = {}) {
  const observed = { ...diagnostics, ...(error instanceof AudioRuntimeError ? error.diagnostics : {}) };
  if (BROWSER_ERRORS.has(error?.name)) observed.browserError = error.name;
  if (SDK_CODES.has(error?.code)) observed.sdkCode = error.code;
  if (observed.phase === 'open-microphone') {
    if (observed.browserError === 'NotAllowedError' || observed.sdkCode === 'PERMISSION_DENIED') observed.reason = 'microphone-permission-denied';
    else if (observed.browserError === 'NotFoundError' || observed.sdkCode === 'DEVICE_NOT_FOUND') observed.reason = 'microphone-not-found';
    else if (observed.browserError === 'NotReadableError' || observed.sdkCode === 'NOT_READABLE') observed.reason = 'microphone-not-readable';
  } else if (['decode-file', 'decode-agent'].includes(observed.phase) && observed.browserError === 'EncodingError') observed.reason = observed.phase === 'decode-agent' ? 'agent-decode-failed' : 'file-decode-failed';
  if (observed.sdkCode === 'UID_CONFLICT') observed.reason = 'rtc-uid-conflict';
  else if (observed.sdkCode === 'TOKEN_EXPIRE') observed.reason = 'rtc-token-expired';
  else if (['NETWORK_ERROR', 'NETWORK_TIMEOUT'].includes(observed.sdkCode)) observed.reason = 'network-failed';
  else if (observed.sdkCode === 'NOT_SUPPORTED' || observed.browserError === 'NotSupportedError') observed.reason = 'not-supported';
  return new AudioRuntimeError(error instanceof AudioRuntimeError ? error.code : fallback, observed);
}
export function duration(value, maximum = 30000) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  return value;
}
export function validateConnection(input) {
  if (!input || typeof input.channel !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(input.channel)
    || !Number.isSafeInteger(input.userId) || input.userId < 1 || input.userId > 4294967295
    || typeof input.rtcToken !== 'string' || !input.rtcToken || input.rtcToken.length > 16384
    || typeof input.pubnubToken !== 'string' || !input.pubnubToken || input.pubnubToken.length > 16384
    || !Array.isArray(input.initialUsers) || input.initialUsers.length > 10000
    || input.initialUsers.some((user) => !user || !Number.isSafeInteger(user.user_id) || typeof user.is_speaker !== 'boolean')) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
const FILE_MIME_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/aac']);
const AGENT_MIME_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm']);
function validateEncodedAudio(input, maximumBytes, mimeTypes) {
  duration(input?.maxDurationMs);
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 || input.bytes.byteLength > maximumBytes || !mimeTypes.has(input.mimeType)) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
export function validateFile(input) { validateEncodedAudio(input, 10 * 1024 * 1024, FILE_MIME_TYPES); }
export function validateAgent(input) { validateEncodedAudio(input, 8 * 1024 * 1024, AGENT_MIME_TYPES); }
const PUBLIC_APP_ID = '938de3e8055e42b281bb8c6f69c21f78';

// Dependencies are explicit so isolated state-machine tests never need device permission.
export function createMediaEngine({ sdk, createReceive, decodeAudio, notify = () => {}, schedule = setTimeout, cancelTimer = clearTimeout }) {
  let client, receive, connected = false, allowed = false, permissionState = 'disconnected';
  let current = null, starting = false, source = null, epoch = 0, timer = null, stopping = null;
  let failed = false;
  const remotes = new Map();
  const remoteVersions = new Map();
  const ring = new PcmRing();
  function state() { return { connected, publishing: current !== null && source !== null, source, canPublish: connected && allowed && !failed, remoteAudioUsers: Array.from(remotes.keys(), Number), permissionState }; }
  function emit() { try { notify({ type: 'state', state: state() }); } catch {} }
  function release(track) {
    if (!track) return;
    try { track.getMediaStreamTrack?.().stop(); } catch {}
    try { track.stopProcessAudioBuffer?.(); } catch {}
    try { track.stop?.(); } catch {}
    try { track.close(); } catch {}
  }
  function assertReady() {
    if (!connected || failed) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (!allowed) throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED');
  }
  function check(ticket) {
    if (ticket !== epoch) throw new AudioRuntimeError('AUDIO_CANCELLED');
    assertReady();
  }
  async function stopPublishing() {
    epoch++;
    if (timer !== null) { cancelTimer(timer); timer = null; }
    const track = current;
    current = null;
    source = null;
    // Close the physical device BEFORE any network await, including failed unpublish.
    release(track);
    emit();
    if (stopping) await stopping;
    const rtc = client;
    if (!rtc) return state();
    stopping = (async () => {
      let shutdownFailed = false;
      if (track) { try { await rtc.unpublish([track]); } catch { shutdownFailed = true; } }
      try { await rtc.setClientRole('audience'); } catch { shutdownFailed = true; }
      if (shutdownFailed) {
        failed = true; allowed = false; connected = false; permissionState = 'reconnect-required'; emit();
        try { notify({ type: 'disconnected', reason: 'rtc-shutdown-failed' }); } catch {}
        void rtc.leave().catch(() => {});
        throw new AudioRuntimeError('AUDIO_STOP_FAILED');
      }
    })();
    try { await stopping; } finally { stopping = null; }
    return state();
  }
  async function invalidate(reason, revoked = false) {
    if (failed) return;
    failed = true;
    allowed = false;
    permissionState = 'reconnect-required';
    connected = false;
    emit();
    const stop = stopPublishing();
    const leave = client?.leave().catch(() => {});
    try { notify({ type: revoked ? 'permission-revoked' : 'disconnected', reason }); } catch {}
    await stop.catch(() => {});
    await leave;
  }
  async function setPermission(canPublish, { revoked = false } = {}) {
    if (failed || !connected) return state();
    allowed = canPublish === true;
    permissionState = allowed ? 'speaker' : 'audience';
    emit();
    if (!allowed) {
      const stop = stopPublishing();
      if (revoked) { try { notify({ type: 'permission-revoked', reason: 'stage-permission-revoked' }); } catch {} }
      await stop;
    }
    return state();
  }
  function detach(uid) {
    const key = String(uid);
    remoteVersions.delete(key);
    const remote = remotes.get(String(uid));
    try { remote?.disconnect(); } catch {}
    remotes.delete(String(uid));
    receive?.setActive(remotes.size > 0);
    emit();
  }
  async function connect({ channel, userId, rtcToken, initialUsers }) {
    if (client) throw new AudioRuntimeError('AUDIO_BUSY');
    const ticket = ++epoch;
    let phase = 'create-client';
    try {
      sdk.setLogLevel(4);
      sdk.disableLogUpload();
      client = sdk.createClient({ mode: 'live', codec: 'vp8' });
      phase = 'receive-setup';
      receive = await createReceive((pcm) => ring.push(pcm));
      if (ticket !== epoch) throw new AudioRuntimeError('AUDIO_CANCELLED');
      const subscribeRemote = (user, mediaType) => {
        const uid = Number(user.uid);
        if (mediaType !== 'audio' || failed || !Number.isSafeInteger(uid) || uid < 1 || uid > 4294967295 || !/^\d+$/.test(String(user.uid))) return;
        const key = String(user.uid);
        const version = Symbol();
        remoteVersions.set(key, version);
        const rtc = client;
        void (async () => {
          try {
            await rtc.subscribe(user, 'audio');
            if (failed || rtc !== client || !connected || remoteVersions.get(key) !== version || user.hasAudio === false) return;
            detach(user.uid);
            const node = receive.attach(user.audioTrack.getMediaStreamTrack());
            remotes.set(String(user.uid), node);
            receive.setActive(true);
            emit();
          } catch { if (!failed && rtc === client) await invalidate('receive-failed'); }
        })();
      };
      client.on('user-published', subscribeRemote);
      client.on('user-unpublished', (user, mediaType) => { if (mediaType === 'audio') detach(user.uid); });
      client.on('user-left', (user) => detach(user.uid));
      client.on('connection-state-change', (next, previous, reason) => {
        if (next === 'RECONNECTING' || (next === 'DISCONNECTED' && (connected || previous === 'CONNECTING' || reason === 'UID_BANNED'))) void invalidate(reason === 'UID_BANNED' ? 'rtc-uid-banned' : next === 'RECONNECTING' ? 'rtc-reconnecting' : 'rtc-disconnected');
      });
      client.on('token-privilege-will-expire', () => { void invalidate('rtc-token-expired'); });
      client.on('token-privilege-did-expire', () => { void invalidate('rtc-token-expired'); });
      phase = 'audience-role';
      await client.setClientRole('audience');
      if (ticket !== epoch) throw new AudioRuntimeError('AUDIO_CANCELLED');
      phase = 'rtc-join';
      await client.join(PUBLIC_APP_ID, channel, rtcToken, userId);
      if (ticket !== epoch || failed) throw new AudioRuntimeError('AUDIO_CANCELLED');
      connected = true;
      allowed = initialUsers.some((user) => user.user_id === userId && user.is_speaker === true);
      permissionState = allowed ? 'speaker' : 'audience';
      for (const user of client.remoteUsers ?? []) if (user.hasAudio) subscribeRemote(user, 'audio');
      emit();
      return state();
    } catch (error) { await disconnect(); throw safeAudioError(error, 'AUDIO_CONNECT_FAILED', { component: 'agora', phase }); }
  }
  async function start(kind, input) {
    assertReady();
    if (starting || current || stopping) throw new AudioRuntimeError('AUDIO_BUSY');
    const buffered = kind !== 'microphone';
    if (kind === 'agent') validateAgent(input);
    else if (buffered) validateFile(input);
    else duration(input?.maxDurationMs);
    starting = true;
    const ticket = ++epoch;
    let track;
    timer = schedule(() => { void stopPublishing().catch(() => {}); }, input.maxDurationMs);
    let phase = buffered ? `decode-${kind}` : 'open-microphone';
    try {
      if (buffered) {
        // Browser decode verifies the actual media before RTC role escalation.
        const buffer = await decodeAudio(input.bytes, input.mimeType);
        check(ticket);
        if (!Number.isFinite(buffer.duration) || buffer.duration <= 0 || buffer.duration * 1000 > input.maxDurationMs) throw new AudioRuntimeError('INVALID_AUDIO_INPUT', { component: kind, phase, reason: `${kind}-duration-exceeds-limit`, maxDurationMs: input.maxDurationMs, decodedDurationMs: buffer.duration * 1000 });
        phase = `create-${kind}-track`;
        track = await sdk.createBufferSourceAudioTrack({ source: buffer });
      } else {
        // This is the ONLY microphone access site. No permission is auto-granted.
        track = await sdk.createMicrophoneAudioTrack();
      }
      check(ticket);
      current = track;
      const media = track.getMediaStreamTrack();
      media.addEventListener?.('ended', () => { if (current === track) void stopPublishing().catch(() => {}); });
      track.on('track-ended', () => { if (current === track) void stopPublishing().catch(() => {}); });
      track.on('source-state-change', (next) => { if (next === 'stopped' && current === track) void stopPublishing().catch(() => {}); });
      phase = 'host-role';
      await client.setClientRole('host');
      check(ticket);
      phase = 'publish-track';
      await client.publish([track]);
      check(ticket);
      if (buffered) { phase = `start-${kind}`; track.startProcessAudioBuffer({ loop: false }); }
      check(ticket);
      source = kind;
      emit();
      return state();
    } catch (error) {
      release(track);
      await stopPublishing().catch(() => {});
      throw safeAudioError(error, 'AUDIO_PUBLISH_FAILED', { component: kind, phase, maxDurationMs: input.maxDurationMs });
    } finally { starting = false; }
  }
  function readFrames({ maxDurationMs = 1000 } = {}) {
    duration(maxDurationMs, 5000);
    if (!connected || failed) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    const droppedDurationMs = ring.takeDroppedSamples() * 1000 / SAMPLE_RATE;
    const samples = ring.read(Math.floor(maxDurationMs * SAMPLE_RATE / 1000));
    if (!samples.length) return { available: false, format: 'pcm16', sampleRate: SAMPLE_RATE, channels: 1, durationMs: 0, droppedDurationMs, data: '' };
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { available: true, format: 'pcm16', sampleRate: SAMPLE_RATE, channels: 1, durationMs: samples.length * 1000 / SAMPLE_RATE, droppedDurationMs, data: btoa(binary) };
  }
  async function disconnect() {
    connected = false; allowed = false; failed = true; permissionState = 'disconnected';
    await stopPublishing().catch(() => {});
    const rtc = client;
    client = null;
    try { rtc?.removeAllListeners(); } catch {}
    try { await rtc?.leave(); } catch {}
    for (const uid of [...remotes.keys()]) detach(uid);
    try { await receive?.close(); } catch {}
    receive = null;
    ring.clear();
    remoteVersions.clear();
    emit();
    return state();
  }
  return { connect, state, setPermission, invalidate, readFrames, publishFile: (input) => start('file', input), publishAgent: (input) => start('agent', input), publishMicrophone: (input) => start('microphone', input), stopPublishing, disconnect };
}

export async function createBrowserReceive(onPcm, workletUrl) {
  const context = new AudioContext();
  try {
    await context.audioWorklet.addModule(workletUrl);
    const processor = new AudioWorkletNode(context, 'clubhouse-receive', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1 });
    const silent = context.createGain();
    silent.gain.value = 0;
    processor.connect(silent).connect(context.destination);
    processor.port.onmessage = ({ data }) => onPcm(data);
    await context.resume();
    if (context.state !== 'running') throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
    const sources = new Set();
    let enabled = false;
    const update = () => processor.port.postMessage(enabled && [...sources].some(({ track }) => !track.muted && track.readyState === 'live'));
    return {
      attach(track) {
        const node = context.createMediaStreamSource(new MediaStream([track]));
        const source = { track, node };
        sources.add(source);
        for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, update);
        node.connect(processor);
        update();
        return { disconnect() {
          node.disconnect();
          sources.delete(source);
          for (const event of ['mute', 'unmute', 'ended']) track.removeEventListener(event, update);
          update();
        } };
      },
      setActive(active) { enabled = active; update(); },
      async close() {
        for (const { track, node } of sources) {
          node.disconnect();
          for (const event of ['mute', 'unmute', 'ended']) track.removeEventListener(event, update);
        }
        sources.clear();
        processor.port.onmessage = null; processor.disconnect(); silent.disconnect(); await context.close();
      },
    };
  } catch { await context.close().catch(() => {}); throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED'); }
}
export async function decodeBrowserAudio(bytes) {
  const context = new AudioContext();
  try { return await context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); }
  finally { await context.close(); }
}
