import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createClient, type ClientOptions } from './client.js';
import { compileContract, loadSpecification } from './contract.js';
import { createAudioRuntime, type AudioRuntimeOptions, type AudioMediaState, type ConnectionInput } from './audio-runtime.js';
import { acquireLocalLease, type LocalLease } from './rate-limit.js';
import { AudioRuntimeError } from './audio/media-engine.js';
import { AUDIO_POLICY_FILE, MAX_AUDIO_BYTES, AudioPolicyError, detectAudioMime, loadAudioPolicy, readApprovedAudio, requireAudioGrant, grantVisibility, type RoomVisibility, type ApprovedAudioFile, type AudioPermission, type AudioMimeType } from './audio-policy.js';
import { actionableError, type ActionableErrorOptions } from './errors.js';
import type { ApiEnvelope, ActionableError } from './api-types.js';
import { createLocalTranscriber, TranscriptionError, type LocalTranscriber, type TranscriptionState, type TranscriptionResult } from './transcription.js';

export type AudioSource = 'agent' | 'file' | 'microphone';
export interface AgentAudioInput { bytes: Uint8Array; mimeType: string; maxDurationMs: number }
export interface FileAudioInput { fileId: string; maxDurationMs: number }
export interface MicrophoneAudioInput { maxDurationMs: number }
export interface AgentStreamInput { sampleRate: number; maxDurationMs: number; idleMs?: number }
export interface AgentStreamWriteInput { pcm: Uint8Array }
export interface AgentStreamWriteState { bufferedMs: number }
export interface ReceiveInput { transcribe?: boolean; chunkDurationMs?: number }
export type ReceiveEvent =
  | { type: 'audio'; pcm: Buffer; format: 'pcm16'; sampleRate: 16000; channels: 1; startMs: number; durationMs: number }
  /** Which members are audible changed. `userId`s as in `roster()`, loudest first; empty when the room fell silent. */
  | { type: 'speakers'; speakers: { userId: number; level: number }[] }
  /** One member's own audio, PCM16 16 kHz mono, sent only while they are making sound. Asked for with `voices(true)`. */
  | { type: 'voice'; userId: number; pcm: Buffer }
  /** Something else happened in the room: a reaction, a chat message, a sound. `userId` is 0 when the message named nobody. */
  | { type: 'signal'; action: string; userId: number; fields: Record<string, string | number | boolean> }
  | ({ type: 'transcript'; timestampOrigin: 'receive-stream'; startMs: number; durationMs: number } & TranscriptionResult)
  | { type: 'error'; error: ActionableError }
  | { type: 'transcription-gap'; startMs: number; durationMs: number; reason: 'busy' };
export interface LeaveFailure { code: string; httpStatus: number | null; requestAttempted: boolean; retryAfterMs: number | null }
export interface RoomMember { userId: number; name: string; username: string; photoUrl: string; speaker: boolean; moderator: boolean }
export interface AudioServiceState {
  channel: string | null; membership: 'none' | 'joining' | 'joined' | 'unknown'; remoteLeaveConfirmed: boolean; connecting: boolean;
  connected: boolean; publishing: boolean; source: AudioSource | null; canPublish: boolean;
  permissionState: AudioMediaState['permissionState']; remoteAudioUsers: number[];
  lastError: string | null; lastTransportEvent: string | null; leaveFailure: LeaveFailure | null; transcription: TranscriptionState | null;
}
export interface DisconnectedAudioState extends AudioServiceState { reason: string; localAudioStopped: boolean }
export interface AudioStatus extends AudioServiceState {
  grants: { channel: string; expiresAt: number; receive: boolean; microphone: boolean; agentAudio: boolean; fileIds: string[] }[];
}
export interface AudioServiceRuntime {
  state(): AudioMediaState;
  connect(input: Omit<ConnectionInput, 'initialUsers'> & { initialUsers: unknown[] }): Promise<unknown>;
  readFrames(input: { maxDurationMs: number; ignore?: number[]; voices?: boolean }): Promise<unknown>;
  publishAgent(input: AgentAudioInput): Promise<unknown>;
  publishFile(input: AgentAudioInput): Promise<unknown>;
  publishMicrophone(input: MicrophoneAudioInput): Promise<unknown>;
  // Optional so an application-supplied runtime without streaming fails closed instead of failing to compile.
  publishAgentStream?(input: AgentStreamInput): Promise<unknown>;
  writeAgentAudio?(input: AgentStreamWriteInput): Promise<unknown>;
  stopPublishing(): Promise<unknown>;
  disconnect(): Promise<unknown>;
}
export interface AudioServiceOptions extends ClientOptions {
  policyFile?: string; audioLockDir?: string;
  createRuntime?: (options: AudioRuntimeOptions) => AudioServiceRuntime;
  createApiClient?: (options: ClientOptions) => { call(id: string, args?: unknown): Promise<ApiEnvelope> };
  createTranscriber?: () => LocalTranscriber | Promise<LocalTranscriber>;
}
export interface ReceiveIterator extends AsyncIterable<ReceiveEvent>, AsyncIterator<ReceiveEvent, undefined, void> {
  next(): Promise<IteratorResult<ReceiveEvent, undefined>>;
  return(): Promise<IteratorResult<ReceiveEvent, undefined>>;
  throw(error: unknown): Promise<IteratorResult<ReceiveEvent, undefined>>;
  [Symbol.asyncIterator](): ReceiveIterator;
}
export interface AudioService {
  state(): AudioServiceState;
  /** Who is in the room, reduced to display fields: the join response, kept current by the room's own member events. */
  roster(): RoomMember[];
  /** The room's title as the join response gave it. Empty when not joined or untitled. */
  title(): string;
  /** Members whose audio is left out of what `receive()` yields, and who are never reported as speaking. Takes effect on the next read. */
  ignore(userIds: number[]): void;
  /** Also yield each audible member's own audio as `voice` events, for per-speaker transcription. Off by default. */
  voices(on: boolean): void;
  status(): Promise<ApiEnvelope<AudioStatus>>;
  connect(args: { channel: string }): Promise<ApiEnvelope<AudioServiceState>>;
  receive(args?: ReceiveInput): ReceiveIterator;
  publishAgent(args: AgentAudioInput): Promise<ApiEnvelope<AudioServiceState>>;
  publishFile(args: FileAudioInput): Promise<ApiEnvelope<AudioServiceState>>;
  publishMicrophone(args: MicrophoneAudioInput): Promise<ApiEnvelope<AudioServiceState>>;
  publishAgentStream(args: AgentStreamInput): Promise<ApiEnvelope<AudioServiceState>>;
  writeAgentAudio(args: AgentStreamWriteInput): Promise<ApiEnvelope<AgentStreamWriteState>>;
  stopPublishing(): Promise<ApiEnvelope<AudioServiceState>>;
  disconnect(): Promise<ApiEnvelope<DisconnectedAudioState>>;
  close(): Promise<ApiEnvelope<DisconnectedAudioState>>;
}

const MAX_RECEIVE_BYTES = 160000;
const MAX_STREAM_DURATION_MS = 300000;
const MAX_STREAM_WRITE_BYTES = 480000;
const MAX_RECEIVE_EVENTS = 128;
const MIME_TYPES: Record<string, true> = { 'audio/wav': true, 'audio/mpeg': true, 'audio/ogg': true, 'audio/webm': true, 'audio/mp4': true };
const closedObject = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((field) => fields.includes(field));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedDuration = (value: unknown, maximum = 30000): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maximum;
function success<T>(data: T): ApiEnvelope<T> { return { ok: true, status: null, data, error: null }; }
function failure(code: string, message: string, details: ActionableErrorOptions = {}): { ok: false; status: null; data: null; error: ActionableError } { return { ok: false, status: null, data: null, error: actionableError(code, message, details) }; }

export async function createAudioService({
  policyFile = AUDIO_POLICY_FILE,
  audioLockDir = join(homedir(), '.clubhouse-ai', 'audio-connection.lock'),
  now = Date.now,
  createRuntime = createAudioRuntime,
  createApiClient,
  createTranscriber = createLocalTranscriber,
  ...clientOptions
}: AudioServiceOptions = {}): Promise<AudioService> {
  let channel: string | null = null, lease: LocalLease | null = null, privateJoin: unknown = null;
  let members: RoomMember[] = [];
  let topic = '';
  let ignoredMembers: number[] = [];
  let perMemberAudio = false;
  let transcriber: LocalTranscriber | null = null, transcriberPromise: Promise<LocalTranscriber> | null = null;
  let membership: AudioServiceState['membership'] = 'none', remoteLeaveConfirmed = true, epoch = 0, publishingEpoch = 0;
  let connecting = false, stopping: Promise<DisconnectedAudioState> | null = null;
  let localShutdownConfirmed = true;
  let monitor: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined, closed = false;
  let publishingFile: Pick<ApprovedAudioFile, 'id' | 'sha256'> | null = null, pendingPublication: AudioSource | null = null;
  // Identifies the one open agent stream; any stop, revocation or new source invalidates it.
  let stream: { epoch: number; publishingEpoch: number } | null = null;
  let activeReceiver: { finish(error?: unknown): Promise<void> } | null = null;
  let lastError: string | null = null, lastTransportEvent: string | null = null, leaveFailure: LeaveFailure | null = null, leaveCleanupTried = false;
  const nativeApi = !createApiClient || createApiClient === createClient;
  const apiOptions: ClientOptions = { ...clientOptions, now, enableWrites: true,
    onPrivateResult(id, data) { if (id === 'join_channel') privateJoin = data; } };
  const api = createApiClient && createApiClient !== createClient
    ? createApiClient(apiOptions)
    : apiOptions.operations !== undefined
      ? createClient({ ...apiOptions, operations: apiOptions.operations })
      : apiOptions.spec !== undefined
        ? createClient({ ...apiOptions, spec: apiOptions.spec })
        : createClient({ ...apiOptions, operations: compileContract(await loadSpecification()) });
  let cancelConnectionWait: (() => void) | null = null;
  const signals: { action: string; userId: number; fields: Record<string, string | number | boolean> }[] = [];
  function takePrivateJoin(): unknown { const joined = privateJoin; privateJoin = null; return joined; }
  const runtime = createRuntime({
    onRoomSignal(event) {
      if (membership !== 'joined') return;
      // Held for whoever is receiving; the oldest go first when nobody is.
      if (signals.length >= 200) signals.shift();
      signals.push(event);
    },
    onRoomMember({ action, userId: id, profile }) {
      if (membership !== 'joined') return;
      const at = members.findIndex((member) => member.userId === id);
      const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 200) : '');
      if (action === 'leave_channel' || action === 'remove_from_channel') { if (at >= 0) members.splice(at, 1); return; }
      if (at < 0) {
        if (!profile || members.length >= 1000) return;
        members.push({ userId: id, name: text(profile.name), username: text(profile.username), photoUrl: /^https:\/\//.test(text(profile.photo_url)) ? text(profile.photo_url) : '', speaker: action === 'add_speaker' || profile.is_speaker === true, moderator: profile.is_moderator === true });
        return;
      }
      const member = members[at]!;
      if (action === 'add_speaker') member.speaker = true;
      else if (action === 'remove_speaker' || action === 'uninvite_speaker') member.speaker = false;
      else if (action === 'make_moderator') member.moderator = true;
      else if (action === 'join_channel' && profile) { member.speaker = profile.is_speaker === true; if (text(profile.name)) member.name = text(profile.name); }
    },
    onPermissionRevoked() { publishingEpoch++; publishingFile = null; lastTransportEvent = 'stage-permission-revoked'; },
    onDisconnected({ reason }) {
      lastTransportEvent = ['control-disconnected', 'browser-closed', 'browser-crashed', 'rtc-disconnected', 'rtc-reconnecting', 'rtc-uid-banned', 'rtc-token-expired', 'rtc-shutdown-failed', 'receive-failed'].includes(reason) ? reason : 'transport-disconnected';
      void disconnectLocal(lastTransportEvent);
    },
  });
  const policy = () => loadAudioPolicy({ policyFile, now });
  function state(): AudioServiceState {
    const media = runtime.state();
    return {
      channel, membership, remoteLeaveConfirmed, connecting,
      connected: media.connected === true, publishing: media.publishing === true,
      source: media.source !== null && ['agent', 'file', 'microphone'].includes(media.source) ? media.source : null,
      canPublish: media.canPublish === true,
      permissionState: ['disconnected', 'audience', 'speaker', 'reconnect-required'].includes(media.permissionState) ? media.permissionState : 'disconnected',
      remoteAudioUsers: Array.isArray(media.remoteAudioUsers) ? media.remoteAudioUsers.filter(Number.isSafeInteger) : [],
      lastError, lastTransportEvent, leaveFailure,
      transcription: transcriber?.state() ?? null,
    };
  }
  function fail(operationId: string, code: string, message: string, options: ActionableErrorOptions = {}) {
    return failure(code, message, {
      operationId, context: { ...state() },
      mutatesRemote: ['connect', 'disconnect', 'close', 'publishAgent', 'publishFile', 'publishMicrophone', 'publishAgentStream', 'writeAgentAudio'].includes(operationId),
      ...options,
    });
  }
  function describeError(operationId: string, error: unknown, options: ActionableErrorOptions = {}) {
    const known = error instanceof AudioPolicyError || error instanceof AudioRuntimeError || error instanceof TranscriptionError;
    const diagnostics = error instanceof AudioRuntimeError ? error.diagnostics : undefined;
    const beforePublishing = diagnostics && typeof diagnostics.phase === 'string' && ['decode-file', 'create-file-track', 'decode-agent', 'create-agent-track', 'create-agent-stream', 'open-microphone', 'host-role'].includes(diagnostics.phase);
    return fail(operationId, known ? error.code : 'AUDIO_RUNTIME_ERROR',
      known ? error.message : 'A private audio runtime exception was withheld. Inspect sanitized state and recovery steps; no automatic retry occurred.',
      { ...options, runtimeDiagnostics: diagnostics,
        ...(beforePublishing ? { remoteOutcome: 'not_published', mutationMayHaveCompleted: false } : {}) });
  }
  function invalidInput(operationId: string) {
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
    } catch (error) { lastError = error instanceof TranscriptionError ? error.code : 'TRANSCRIPTION_WORKER_FAILED'; }
  }
  async function release() {
    if (!lease || connecting) return;
    const owned = lease; lease = null;
    const result = await owned.release();
    if (!result.ok) lastError = 'RATE_POLICY_INVALID';
  }
  function clearTimers() { clearInterval(monitor); clearInterval(heartbeat); monitor = undefined; heartbeat = undefined; }
  async function disconnectLocal(reason = 'operator-disconnected'): Promise<DisconnectedAudioState> {
    epoch++; publishingEpoch++; publishingFile = null; clearTimers(); members = []; topic = '';
    cancelConnectionWait?.();
    const receivingCleanup = activeReceiver?.finish(new AudioPolicyError('AUDIO_CANCELLED', 'Receiving was cancelled by disconnect or grant revocation; queued audio and text were withheld.'));
    if (stopping) return stopping;
    stopping = (async () => {
      await Promise.all([
        runtime.disconnect().then(() => {
          localShutdownConfirmed = !runtime.state().publishing && !runtime.state().connected;
        }).catch(() => { localShutdownConfirmed = false; lastError = 'AUDIO_DISCONNECT_FAILED'; }),
        receivingCleanup ?? cancelRecognition(),
      ]);
      const localAudioStopped = localShutdownConfirmed && !runtime.state().publishing && !runtime.state().connected;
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
  async function checkGrant(permission: AudioPermission) {
    if (closed || !channel || !runtime.state().connected) throw new AudioPolicyError('AUDIO_NOT_CONNECTED', 'Connect an approved private room first.');
    const current = await policy();
    if (permission !== 'receive') requireAudioGrant(current, channel, 'receive', now);
    requireAudioGrant(current, channel, permission, now);
    return current;
  }
  function ensureCurrent(ticket: number, publishTicket: number) {
    if (ticket !== epoch || publishTicket !== publishingEpoch || !runtime.state().connected) throw new AudioPolicyError('AUDIO_CANCELLED', 'The audio operation was cancelled before publication completed.');
  }
  function ensureReceiving(ticket: number) {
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
          || (publishingFile && (!grant.fileIds.includes(publishingFile.id) || !current.files.some((file) => file.id === publishingFile?.id && file.sha256 === publishingFile?.sha256)))) {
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
        // BUSY and RATE_LIMITED are this machine's own queue saying "not yet":
        // the request was never sent, so presence has not failed. Ask again
        // rather than leave the room over another caller's turn.
        let result = await api.call('active_ping', { channel });
        for (let tries = 0; tries < 8 && ticket === epoch && !result.ok && (result.error?.code === 'BUSY' || result.error?.code === 'RATE_LIMITED'); tries++) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          result = await api.call('active_ping', { channel });
        }
        if (ticket === epoch && !result.ok) { lastError = result.error?.code ?? 'PRESENCE_FAILED'; await disconnectLocal('presence-unconfirmed'); }
      } catch { if (ticket === epoch) await disconnectLocal('presence-unconfirmed'); }
      finally { pinging = false; }
    }, 45000);
    heartbeat.unref?.();
  }
  async function connect(args: unknown): Promise<ApiEnvelope<AudioServiceState>> {
    if (!closedObject(args, ['channel']) || typeof args.channel !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(args.channel)) return invalidInput('connect');
    if (closed) return fail('connect', 'AUDIO_CANCELLED', 'This audio service has been closed.');
    if (connecting || stopping || lease || channel || runtime.state().connected || runtime.state().publishing) return fail('connect', 'AUDIO_BUSY', 'Disconnect existing or unconfirmed room membership and local media before connecting again.');
    connecting = true;
    const target = args.channel, ticket = ++epoch;
    let joinAttempted = false, phase = 'operator-authorization', observedVisibilityType = 'unobserved', requiredVisibilityType: RoomVisibility = 'dm';
    try {
      requireAudioGrant(await policy(), target, 'receive', now);
      phase = 'identity';
      const me = await api.call('me', {});
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled before joining.');
      if (!me.ok) return { ...me, data: null };
      const userId = record(me.data) && record(me.data.user_profile) ? me.data.user_profile.user_id : undefined;
      if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 1 || userId > 4294967295) throw new AudioPolicyError('IDENTITY_REQUIRED', 'The fresh authenticated me response did not provide a valid numeric user identity.');
      if (nativeApi) {
        phase = 'join-spacing';
        // Pace the first join attempt after identity completion, not a denied request retry.
        // Completion is after native admission/dispatch, so this also covers admission I/O time.
        const deadline = performance.now() + 3000;
        while (ticket === epoch && performance.now() < deadline) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, Math.ceil(deadline - performance.now()));
            function done() { clearTimeout(timer); cancelConnectionWait = null; resolve(); }
            cancelConnectionWait = done;
          });
        }
        if (ticket !== epoch || closed) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled before joining.');
      }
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
      joinAttempted = result.error?.details?.requestAttempted ?? (result.ok || result.status !== null || ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'CLIENT_ERROR', 'RATE_POLICY_INVALID'].includes(result.error?.code ?? ''));
      if (!result.ok) {
        membership = joinAttempted ? 'unknown' : 'none';
        if (!joinAttempted) { channel = null; remoteLeaveConfirmed = true; }
        else { connecting = false; await disconnectLocal('connection-failed'); }
        return { ...result, data: null, error: { ...result.error, details: { ...result.error.details, context: { ...result.error.details.context, audioConnection: state() } } } };
      }
      membership = 'joined'; phase = 'join-response-contract';
      const joined = takePrivateJoin();
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled; no audio is started.');
      requiredVisibilityType = grantVisibility(requireAudioGrant(await policy(), target, 'receive', now));
      const visibilityType = record(joined) && record(joined.privacy_settings) ? joined.privacy_settings.type : undefined;
      observedVisibilityType = typeof visibilityType === 'string' && ['dm', 'house', 'friend', 'friend_of_friend', 'public', 'social', 'closed', 'club'].includes(visibilityType) ? visibilityType : 'unknown';
      if (requiredVisibilityType === 'dm') {
        if (!record(joined) || joined.is_private !== true || joined.is_public_room === true || visibilityType !== 'dm' || joined.channel !== target) throw new AudioPolicyError('PRIVATE_ROOM_UNVERIFIED', 'The exact approved room must report privacy_settings.type="dm", is_private=true and no public-room assertion. Broader or missing visibility metadata is not accepted.');
      } else if (!record(joined) || joined.channel !== target || visibilityType !== requiredVisibilityType) {
        // The operator approved one named visibility. A room that reports any
        // other — broader, narrower or none — is not the room they approved.
        throw new AudioPolicyError('ROOM_VISIBILITY_MISMATCH', 'The approved room must report exactly the visibility the operator authorized. Missing or different visibility metadata is not accepted.');
      }
      if (typeof joined.token !== 'string' || !joined.token || typeof joined.pubnub_token !== 'string' || !joined.pubnub_token || !Array.isArray(joined.users) || joined.users.length > 1000 || !(joined.users as unknown[]).some((user) => record(user) && user.user_id === userId)) throw new AudioPolicyError('AUDIO_JOIN_CONTRACT_UNKNOWN', 'The authenticated join did not provide the verified RTC/control contract and current identity. No audio is started.');
      topic = typeof joined.topic === 'string' ? joined.topic.slice(0, 200) : '';
      members = (joined.users as unknown[]).flatMap((user) => {
        if (!record(user) || typeof user.user_id !== 'number') return [];
        const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 200) : '');
        return [{ userId: user.user_id, name: text(user.name), username: text(user.username), photoUrl: /^https:\/\//.test(text(user.photo_url)) ? text(user.photo_url) : '', speaker: user.is_speaker === true, moderator: user.is_moderator === true }];
      });
      phase = 'rtc-connection';
      localShutdownConfirmed = false;
      await runtime.connect({ channel: target, userId, rtcToken: joined.token, pubnubToken: joined.pubnub_token, initialUsers: joined.users as unknown[] });
      if (ticket !== epoch) throw new AudioPolicyError('AUDIO_CANCELLED', 'The connection was cancelled; no audio is started.');
      requireAudioGrant(await policy(), target, 'receive', now);
      startTimers();
      return success(state());
    } catch (error) {
      connecting = false;
      await disconnectLocal('connection-failed');
      return describeError('connect', error, {
        phase, requestAttempted: joinAttempted,
        ...(phase === 'join-response-contract' ? { context: { ...state(), requiredVisibilityType, observedVisibilityType } } : {}),
      });
    } finally {
      privateJoin = null; connecting = false;
      if (localShutdownConfirmed && !runtime.state().connected && !runtime.state().publishing) await release();
    }
  }
  async function status() {
    try {
      const current = await policy();
      return success({ ...state(), grants: current.grants.filter((grant) => grant.expiresAt > now()).map(({ channel, expiresAt, receive, microphone, agentAudio, fileIds }) => ({ channel, expiresAt, receive, microphone, agentAudio: agentAudio === true, fileIds })) });
    } catch (error) { return describeError('status', error); }
  }
  async function publish(source: AudioSource, args: unknown): Promise<ApiEnvelope<AudioServiceState>> {
    const operationId = { agent: 'publishAgent', file: 'publishFile', microphone: 'publishMicrophone' }[source];
    const fields = { agent: ['bytes', 'mimeType', 'maxDurationMs'], file: ['fileId', 'maxDurationMs'], microphone: ['maxDurationMs'] }[source];
    if (!closedObject(args, fields) || !boundedDuration(args.maxDurationMs)
      || (source === 'agent' && (!(args.bytes instanceof Uint8Array) || typeof args.mimeType !== 'string' || MIME_TYPES[args.mimeType] !== true))
      || (source === 'file' && (typeof args.fileId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(args.fileId)))) return invalidInput(operationId);
    if (pendingPublication || runtime.state().publishing) return fail(operationId, 'AUDIO_BUSY', 'Another source is publishing or publication is still pending. Stop it explicitly before selecting a new source.');
    pendingPublication = source; stream = null;
    const ticket = epoch, publishTicket = publishingEpoch;
    const permission: AudioPermission = source === 'file' ? `file:${args.fileId}` : source;
    let requestAttempted = false, phase = 'audio-precondition';
    try {
      const current = await checkGrant(permission); ensureCurrent(ticket, publishTicket);
      let bytes: Buffer | undefined, mimeType: string | undefined, file: ApprovedAudioFile | undefined;
      if (source === 'agent') {
        const inputBytes = args.bytes as Uint8Array, inputMime = args.mimeType as string; // Validated for the agent source above.
        phase = 'agent-audio-validation';
        if (inputBytes.byteLength < 12 || inputBytes.byteLength > MAX_AUDIO_BYTES) throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio must contain a supported audio container of at most 8 MiB.');
        // The caller retains its array; publication uses a bounded immutable snapshot.
        bytes = Buffer.from(inputBytes); mimeType = inputMime;
        let detected: AudioMimeType;
        try { detected = detectAudioMime(bytes); } catch (error) {
          if (!(error instanceof AudioPolicyError)) throw error;
          throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio must have a supported WAV, MP3, Ogg, WebM or MP4 container header.');
        }
        if (detected !== mimeType) throw new AudioPolicyError('INVALID_AUDIO_INPUT', 'Generated audio container bytes must match mimeType.');
      } else if (source === 'file') {
        phase = 'file-validation';
        file = current.files.find((entry) => entry.id === args.fileId);
        if (!file) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'This audio file is not authorized for this room.');
        bytes = await readApprovedAudio(file); mimeType = file.mimeType;
      }
      const renewed = await checkGrant(permission); ensureCurrent(ticket, publishTicket);
      if (file && !renewed.files.some((entry) => entry.id === file?.id && entry.sha256 === file?.sha256 && entry.path === file?.path && entry.mimeType === file?.mimeType)) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'File approval changed before publication.');
      requireStage();
      publishingFile = file ? { id: file.id, sha256: file.sha256 } : null;
      phase = `${source}-publication`; requestAttempted = true;
      try {
        if (source === 'agent') await runtime.publishAgent({ bytes: bytes!, mimeType: mimeType!, maxDurationMs: args.maxDurationMs });
        else if (source === 'file') await runtime.publishFile({ bytes: bytes!, mimeType: mimeType!, maxDurationMs: args.maxDurationMs });
        else await runtime.publishMicrophone({ maxDurationMs: args.maxDurationMs });
        const latest = await checkGrant(permission); ensureCurrent(ticket, publishTicket); requireStage();
        if (file && !latest.files.some((entry) => entry.id === file?.id && entry.sha256 === file?.sha256 && entry.path === file?.path && entry.mimeType === file?.mimeType)) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'File approval changed during publication.');
      } catch (error) {
        publishingEpoch++; publishingFile = null;
        await runtime.stopPublishing();
        throw error;
      }
      return success(state());
    } catch (error) { return describeError(operationId, error, { phase, requestAttempted }); }
    finally { pendingPublication = null; }
  }
  async function publishAgentStream(args: unknown): Promise<ApiEnvelope<AudioServiceState>> {
    const operationId = 'publishAgentStream';
    if (!closedObject(args, ['sampleRate', 'maxDurationMs', 'idleMs']) || !boundedDuration(args.maxDurationMs, MAX_STREAM_DURATION_MS)
      || typeof args.sampleRate !== 'number' || !Number.isInteger(args.sampleRate) || args.sampleRate < 8000 || args.sampleRate > 48000
      || (args.idleMs !== undefined && (typeof args.idleMs !== 'number' || !Number.isInteger(args.idleMs) || args.idleMs < 250 || args.idleMs > 10000))) return invalidInput(operationId);
    if (pendingPublication || runtime.state().publishing) return fail(operationId, 'AUDIO_BUSY', 'Another source is publishing or publication is still pending. Stop it explicitly before selecting a new source.');
    pendingPublication = 'agent'; stream = null;
    const ticket = epoch, publishTicket = publishingEpoch;
    let requestAttempted = false, phase = 'audio-precondition';
    try {
      await checkGrant('agent'); ensureCurrent(ticket, publishTicket);
      requireStage();
      if (!runtime.publishAgentStream || !runtime.writeAgentAudio) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED', { component: 'agent', phase: 'create-agent-stream', reason: 'not-supported' });
      publishingFile = null;
      phase = 'agent-stream-publication'; requestAttempted = true;
      try {
        await runtime.publishAgentStream({ sampleRate: args.sampleRate, maxDurationMs: args.maxDurationMs, ...(args.idleMs === undefined ? {} : { idleMs: args.idleMs }) });
        await checkGrant('agent'); ensureCurrent(ticket, publishTicket); requireStage();
      } catch (error) {
        publishingEpoch++;
        await runtime.stopPublishing();
        throw error;
      }
      stream = { epoch: ticket, publishingEpoch: publishTicket };
      return success(state());
    } catch (error) { return describeError(operationId, error, { phase, requestAttempted }); }
    finally { pendingPublication = null; }
  }
  async function writeAgentAudio(args: unknown): Promise<ApiEnvelope<AgentStreamWriteState>> {
    const operationId = 'writeAgentAudio';
    if (!closedObject(args, ['pcm']) || !(args.pcm instanceof Uint8Array) || args.pcm.byteLength < 2 || args.pcm.byteLength % 2 || args.pcm.byteLength > MAX_STREAM_WRITE_BYTES) return invalidInput(operationId);
    const open = stream;
    // The stream ends on idle, deadline, stop or revocation; a write never reopens it.
    const ensureOpen = () => {
      const media = runtime.state();
      if (!open || open !== stream || open.epoch !== epoch || open.publishingEpoch !== publishingEpoch || !media.publishing || media.source !== 'agent') {
        throw new AudioPolicyError('AUDIO_STREAM_CLOSED', 'No agent audio stream is open. Start one with publishAgentStream before writing; the audio was not queued.');
      }
    };
    let requestAttempted = false, phase = 'audio-precondition';
    try {
      ensureOpen();
      await checkGrant('agent'); ensureOpen(); requireStage();
      phase = 'agent-stream-write'; requestAttempted = true;
      // The caller retains its array; the stream queues an immutable snapshot.
      const written = await runtime.writeAgentAudio!({ pcm: Uint8Array.from(args.pcm) });
      if (!record(written) || typeof written.bufferedMs !== 'number' || !Number.isFinite(written.bufferedMs) || written.bufferedMs < 0) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED');
      return success({ bufferedMs: written.bufferedMs });
    } catch (error) {
      // Lost authorization or stage ends the stream; a full buffer or closed stream does not.
      if (open && open === stream && (error instanceof AudioPolicyError || error instanceof AudioRuntimeError) && ['AUDIO_NOT_AUTHORIZED', 'AUDIO_POLICY_INVALID', 'AUDIO_PERMISSION_REQUIRED'].includes(error.code)) {
        publishingEpoch++; stream = null;
        await runtime.stopPublishing().catch(() => {});
      }
      return describeError(operationId, error, { phase, requestAttempted });
    }
  }
  function receive(args: unknown = {}): ReceiveIterator {
    const valid = closedObject(args, ['transcribe', 'chunkDurationMs'])
      && (args.transcribe === undefined || typeof args.transcribe === 'boolean')
      && (args.chunkDurationMs === undefined || boundedDuration(args.chunkDurationMs, 5000));
    const transcribe = valid && args.transcribe !== false, chunkBytes = valid ? (typeof args.chunkDurationMs === 'number' ? args.chunkDurationMs : 5000) * 32 : 0;
    const ticket = epoch;
    let started = false, ended = false, cleanup: Promise<void> | null = null, timer: NodeJS.Timeout | undefined;
    let draining: Promise<void> | null = null, reading = false, wake: (() => void) | null = null;
    let queue: ReceiveEvent[] = [], queuedBytes = 0, offsetBytes = 0, recognitionBusy = false, speakersKey = '';
    let accumulation: Buffer | null = null, accumulatedBytes = 0, chunkStartMs = 0, chunkOpenedAt = 0;
    const receiver = { finish };
    const current = () => !ended && activeReceiver === receiver && ticket === epoch && !closed;
    function notify() { const resolve = wake; wake = null; resolve?.(); }
    function finish(error: unknown = null): Promise<void> {
      if (ended) return cleanup ?? Promise.resolve();
      ended = true; clearInterval(timer); timer = undefined;
      queue = error ? [{ type: 'error', error: describeError('receive', error, { phase: 'audio-receive' }).error }] : [];
      queuedBytes = 0; accumulation = null; accumulatedBytes = 0;
      notify();
      if (activeReceiver !== receiver) return Promise.resolve();
      cleanup = Promise.all([cancelRecognition(), draining?.catch(() => {})]).then(() => {
        if (activeReceiver === receiver) activeReceiver = null;
      });
      return cleanup;
    }
    function enqueue(event: ReceiveEvent) {
      if (!current()) return;
      const bytes = event.type === 'audio' ? event.pcm.byteLength : 0;
      if (queuedBytes + bytes > MAX_RECEIVE_BYTES || queue.length >= MAX_RECEIVE_EVENTS) {
        void finish(new AudioPolicyError('AUDIO_RECEIVE_OVERFLOW', 'The receive consumer fell behind the bounded event queue. Queued audio and text were withheld.'));
        return;
      }
      queue.push(event); queuedBytes += bytes; notify();
    }
    async function recognize(pcm: Buffer, startMs: number) {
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
        const captured = accumulation!.subarray(0, accumulatedBytes);
        accumulation = Buffer.allocUnsafe(chunkBytes);
        void recognize(captured, chunkStartMs);
      }
      accumulatedBytes = 0;
    }
    function aggregate(pcm: Buffer, startMs: number) {
      let consumed = 0;
      while (consumed < pcm.byteLength && current()) {
        if (!accumulatedBytes) { chunkStartMs = startMs + consumed / 32; chunkOpenedAt = now(); }
        const count = Math.min(chunkBytes - accumulatedBytes, pcm.byteLength - consumed);
        accumulation!.set(pcm.subarray(consumed, consumed + count), accumulatedBytes);
        accumulatedBytes += count; consumed += count;
        if (accumulatedBytes === chunkBytes) flushAggregation();
      }
    }
    async function drain() {
      try {
        await checkGrant('receive'); ensureReceiving(ticket);
        if (!current()) return;
        const frames = await runtime.readFrames({ maxDurationMs: 5000, ignore: ignoredMembers, voices: perMemberAudio });
        if (!current()) return;
        await checkGrant('receive'); ensureReceiving(ticket);
        if (!current()) return;
        if (!record(frames)) throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned an invalid PCM frame.');
        if (frames.droppedDurationMs !== undefined && (typeof frames.droppedDurationMs !== 'number' || !Number.isFinite(frames.droppedDurationMs) || frames.droppedDurationMs < 0)) throw new AudioPolicyError('AUDIO_RECEIVE_INVALID', 'The runtime returned an invalid receive-overflow counter.');
        if (typeof frames.droppedDurationMs === 'number' && frames.droppedDurationMs > 0) throw new AudioPolicyError('AUDIO_RECEIVE_OVERFLOW', 'The browser receive buffer overflowed. No discontinuous audio is emitted.');
        for (const signal of signals.splice(0)) enqueue({ type: 'signal', ...signal });
        if (Array.isArray(frames.speakers) && frames.speakers.length <= 8) {
          const heard = (frames.speakers as unknown[]).flatMap((entry) => record(entry) && typeof entry.uid === 'number' && Number.isSafeInteger(entry.uid) && entry.uid > 0 && typeof entry.level === 'number' && entry.level >= 0 && entry.level <= 1 ? [{ userId: entry.uid, level: entry.level }] : []);
          const key = heard.map((entry) => entry.userId).join(',');
          if (key !== speakersKey) { speakersKey = key; enqueue({ type: 'speakers', speakers: heard }); }
        }
        if (perMemberAudio && Array.isArray(frames.voices) && frames.voices.length <= 64) {
          for (const entry of frames.voices as unknown[]) {
            if (!record(entry) || typeof entry.uid !== 'number' || !Number.isSafeInteger(entry.uid) || entry.uid <= 0 || typeof entry.data !== 'string' || entry.data.length > 280000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data)) continue;
            const voice = Buffer.from(entry.data, 'base64');
            if (voice.byteLength && voice.byteLength % 2 === 0) enqueue({ type: 'voice', userId: entry.uid, pcm: voice });
          }
        }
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
    const iterator: ReceiveIterator = {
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
              const value = queue.shift()!;
              if (value.type === 'audio') queuedBytes -= value.pcm.byteLength;
              return { done: false, value };
            }
            if (ended) return { done: true, value: undefined };
            await new Promise<void>((resolve) => { wake = resolve; });
          }
        } finally { reading = false; }
      },
      async return() { const pending = finish(); queue = []; queuedBytes = 0; await pending; return { done: true, value: undefined }; },
      async throw(error: unknown) { const pending = finish(); queue = []; queuedBytes = 0; await pending; throw error; },
    };
    return iterator;
  }
  async function disconnectResult(operationId: string, reason: string): Promise<ApiEnvelope<DisconnectedAudioState>> {
    try {
      const disconnected = await disconnectLocal(reason);
      if (!disconnected.localAudioStopped) return fail(operationId, 'AUDIO_DISCONNECT_FAILED', 'Local audio shutdown could not be confirmed. Close the isolated audio browser and check the physical microphone.', { phase: 'local-audio-shutdown', context: { ...disconnected } });
      if (transcriber?.state().stopping) return fail(operationId, 'TRANSCRIPTION_STOP_FAILED', 'The local recognition worker has not confirmed termination. Captured data may remain in that owned worker.', { phase: 'local-transcription-shutdown', context: { ...disconnected } });
      if (!disconnected.remoteLeaveConfirmed) return fail(operationId, 'REMOTE_LEAVE_UNCONFIRMED', 'Local audio stopped, but room leave is unconfirmed. No automatic leave retry occurred.', { phase: 'remote-leave', requestAttempted: leaveFailure?.requestAttempted ?? false, retryAfterMs: leaveFailure?.retryAfterMs });
      return success(disconnected);
    } catch (error) { return describeError(operationId, error, { phase: 'audio-disconnect' }); }
  }
  return {
    state, status, connect, receive,
    roster: () => (membership === 'joined' ? members.map((member) => ({ ...member })) : []),
    title: () => (membership === 'joined' ? topic : ''),
    voices: (on) => { perMemberAudio = on === true; },
    ignore: (userIds) => { ignoredMembers = [...new Set(userIds.filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 200); },
    publishAgent: (args) => publish('agent', args),
    publishFile: (args) => publish('file', args),
    publishMicrophone: (args) => publish('microphone', args),
    publishAgentStream, writeAgentAudio,
    async stopPublishing() {
      publishingEpoch++; publishingFile = null; stream = null;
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
