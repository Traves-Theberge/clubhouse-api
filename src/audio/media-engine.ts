import { PcmRing, SAMPLE_RATE, MAX_STREAM_BUFFER_MS } from './pcm.js';
import type { AudioMediaState, AudioPermissionState, AudioSource, AudioDiagnostics, AudioNotify, AudioEvent, ConnectionInput, EncodedAudioInput, MicrophoneInput, ReceiveFrames, StreamInput, StreamWrite, AudioBridgeMethod, AudioBridgeValue } from './media-types.js';
import type { LocalAudioTrack, RemoteAudioUser, RtcClient, MediaSdk, BrowserReceive, ReceiveNode, BrowserStream, BrowserStreamOptions } from './browser-types.js';
import { isJsonObject as isRecord } from '../api-types.js';
export { isJsonObject as isRecord } from '../api-types.js';

const MESSAGES = Object.freeze({
  INVALID_AUDIO_INPUT: 'Audio input is invalid or exceeds its finite size or duration limit.',
  AUDIO_NOT_CONNECTED: 'Audio is not connected. Explicitly reconnect before continuing.',
  AUDIO_PERMISSION_REQUIRED: 'The current room stage does not authorize publishing.',
  AUDIO_BUSY: 'An audio source is already active or starting.',
  AUDIO_CANCELLED: 'Audio start was cancelled; no source remains active.',
  AUDIO_CONNECT_FAILED: 'Audio connection failed. Explicitly disconnect and reconnect.',
  AUDIO_PUBLISH_FAILED: 'Audio publishing failed; audio resources have been released.',
  AUDIO_STREAM_CLOSED: 'No agent audio stream is open. Start one before writing audio.',
  AUDIO_STREAM_OVERFLOW: 'The agent audio stream buffer is full. The rejected audio was not queued.',
  AUDIO_NO_FRAMES: 'No received audio frames are available.',
  AUDIO_RECEIVE_FAILED: 'Audio receive processing failed. Explicitly reconnect.',
  AUDIO_STOP_FAILED: 'Audio transport could not confirm shutdown. The local audio source is closed.',
  AUDIO_DISCONNECT_FAILED: 'Local audio shutdown is not confirmed. Close the owning browser and verify that capture has stopped.',
});
const COMPONENTS: Readonly<Record<string, true>> = { agora: true, pubnub: true, 'browser-bridge': true, microphone: true, file: true, agent: true, receive: true };
const PHASES: Readonly<Record<string, true>> = { 'create-client': true, 'receive-setup': true, 'audience-role': true, 'rtc-join': true, 'decode-file': true, 'create-file-track': true, 'start-file': true, 'decode-agent': true, 'create-agent-track': true, 'create-agent-stream': true, 'start-agent': true, 'open-microphone': true, 'host-role': true, 'publish-track': true, 'control-subscribe': true, 'bridge-startup': true, readFrames: true, stopPublishing: true, disconnect: true, connect: true, publishFile: true, publishAgent: true, publishMicrophone: true, publishAgentStream: true, writeAgentAudio: true };
const REASONS: Readonly<Record<string, true>> = { 'microphone-permission-denied': true, 'microphone-not-found': true, 'microphone-not-readable': true, 'file-decode-failed': true, 'file-duration-exceeds-limit': true, 'agent-decode-failed': true, 'agent-duration-exceeds-limit': true, 'rtc-uid-conflict': true, 'rtc-token-expired': true, 'network-failed': true, 'not-supported': true, 'control-subscription-failed': true, 'unsafe-browser-logging': true };
const BROWSER_ERRORS = { NotAllowedError: true, NotFoundError: true, NotReadableError: true, NotSupportedError: true, EncodingError: true, AbortError: true } as const;
const SDK_CODES = { PERMISSION_DENIED: true, DEVICE_NOT_FOUND: true, NOT_READABLE: true, UID_CONFLICT: true, TOKEN_EXPIRE: true, NETWORK_ERROR: true, NETWORK_TIMEOUT: true, NOT_SUPPORTED: true } as const;
function listed<Key extends string>(table: Readonly<Record<Key, true>>, value: unknown): value is Key { return typeof value === 'string' && Object.hasOwn(table, value); }
export function isAudioState(value: unknown): value is AudioMediaState {
  return isRecord(value) && typeof value.connected === 'boolean' && typeof value.publishing === 'boolean' && typeof value.canPublish === 'boolean'
    && (value.source === null || value.source === 'file' || value.source === 'agent' || value.source === 'microphone')
    && Array.isArray(value.remoteAudioUsers) && value.remoteAudioUsers.every((id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 && id <= 4294967295)
    && typeof value.permissionState === 'string' && ['disconnected', 'speaker', 'audience', 'reconnect-required'].includes(value.permissionState);
}
export function isReceiveFrames(value: unknown): value is ReceiveFrames {
  return isRecord(value) && typeof value.available === 'boolean' && value.format === 'pcm16' && value.sampleRate === SAMPLE_RATE && value.channels === 1
    && typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && typeof value.droppedDurationMs === 'number' && Number.isFinite(value.droppedDurationMs) && typeof value.data === 'string';
}
export function isStreamWrite(value: unknown): value is StreamWrite {
  return isRecord(value) && typeof value.bufferedMs === 'number' && Number.isFinite(value.bufferedMs) && value.bufferedMs >= 0;
}
export function isAudioEvent(value: unknown): value is AudioEvent {
  return isRecord(value) && (value.type === 'state' ? isAudioState(value.state) : (value.type === 'permission-revoked' || value.type === 'disconnected') && typeof value.reason === 'string');
}
function sanitizedDiagnostics(value: unknown = {}): AudioDiagnostics {
  const result: AudioDiagnostics = {};
  if (!isRecord(value)) return result;
  if (listed(COMPONENTS, value.component)) result.component = value.component;
  if (listed(PHASES, value.phase)) result.phase = value.phase;
  if (listed(REASONS, value.reason)) result.reason = value.reason;
  if (listed(BROWSER_ERRORS, value.browserError)) result.browserError = value.browserError;
  if (listed(SDK_CODES, value.sdkCode)) result.sdkCode = value.sdkCode;
  for (const key of ['maxDurationMs', 'decodedDurationMs'] as const) {
    const number = value[key];
    if (typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER) result[key] = number;
  }
  return result;
}
export class AudioRuntimeError extends Error {
  code: keyof typeof MESSAGES;
  diagnostics: AudioDiagnostics;
  constructor(code: string, diagnostics: unknown = {}) {
    const safeCode = Object.hasOwn(MESSAGES, code) ? code as keyof typeof MESSAGES : 'AUDIO_CONNECT_FAILED';
    super(MESSAGES[safeCode]);
    this.name = 'AudioRuntimeError';
    this.code = safeCode;
    this.diagnostics = sanitizedDiagnostics(diagnostics);
  }
}
export function safeAudioError(error: unknown, fallback = 'AUDIO_CONNECT_FAILED', diagnostics: AudioDiagnostics = {}) {
  const observed: AudioDiagnostics = { ...diagnostics, ...(error instanceof AudioRuntimeError ? error.diagnostics : {}) };
  if (isRecord(error) && listed(BROWSER_ERRORS, error.name)) observed.browserError = error.name;
  if (isRecord(error) && listed(SDK_CODES, error.code)) observed.sdkCode = error.code;
  if (observed.phase === 'open-microphone') {
    if (observed.browserError === 'NotAllowedError' || observed.sdkCode === 'PERMISSION_DENIED') observed.reason = 'microphone-permission-denied';
    else if (observed.browserError === 'NotFoundError' || observed.sdkCode === 'DEVICE_NOT_FOUND') observed.reason = 'microphone-not-found';
    else if (observed.browserError === 'NotReadableError' || observed.sdkCode === 'NOT_READABLE') observed.reason = 'microphone-not-readable';
  } else if ((observed.phase === 'decode-file' || observed.phase === 'decode-agent') && observed.browserError === 'EncodingError') observed.reason = observed.phase === 'decode-agent' ? 'agent-decode-failed' : 'file-decode-failed';
  if (observed.sdkCode === 'UID_CONFLICT') observed.reason = 'rtc-uid-conflict';
  else if (observed.sdkCode === 'TOKEN_EXPIRE') observed.reason = 'rtc-token-expired';
  else if (observed.sdkCode === 'NETWORK_ERROR' || observed.sdkCode === 'NETWORK_TIMEOUT') observed.reason = 'network-failed';
  else if (observed.sdkCode === 'NOT_SUPPORTED' || observed.browserError === 'NotSupportedError') observed.reason = 'not-supported';
  return new AudioRuntimeError(error instanceof AudioRuntimeError ? error.code : fallback, observed);
}
export function duration(value: unknown, maximum = 30000): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  return value;
}
function validateMediaConnection(input: unknown): asserts input is Pick<ConnectionInput, 'channel' | 'userId' | 'rtcToken' | 'initialUsers'> {
  if (!isRecord(input) || typeof input.channel !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(input.channel)
    || typeof input.userId !== 'number' || !Number.isSafeInteger(input.userId) || input.userId < 1 || input.userId > 4294967295
    || typeof input.rtcToken !== 'string' || !input.rtcToken || input.rtcToken.length > 16384
    || !Array.isArray(input.initialUsers) || input.initialUsers.length > 10000
    || input.initialUsers.some((user: unknown) => !isRecord(user) || typeof user.user_id !== 'number' || !Number.isSafeInteger(user.user_id) || typeof user.is_speaker !== 'boolean')) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
export function validateConnection(input: unknown): asserts input is ConnectionInput {
  validateMediaConnection(input);
  if (!('pubnubToken' in input) || typeof input.pubnubToken !== 'string' || !input.pubnubToken || input.pubnubToken.length > 16384) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
}
const FILE_MIME_TYPES: Readonly<Record<string, true>> = { 'audio/wav': true, 'audio/x-wav': true, 'audio/mpeg': true, 'audio/mp4': true, 'audio/ogg': true, 'audio/webm': true, 'audio/flac': true, 'audio/aac': true };
const AGENT_MIME_TYPES: Readonly<Record<string, true>> = { 'audio/wav': true, 'audio/mpeg': true, 'audio/mp4': true, 'audio/ogg': true, 'audio/webm': true };
function validateEncodedAudio(input: unknown, maximumBytes: number, mimeTypes: Readonly<Record<string, true>>): asserts input is EncodedAudioInput {
  duration(isRecord(input) ? input.maxDurationMs : undefined);
  if (!isRecord(input) || !(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 || input.bytes.byteLength > maximumBytes || !listed(mimeTypes, input.mimeType)) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
export function validateFile(input: unknown): asserts input is EncodedAudioInput { validateEncodedAudio(input, 10 * 1024 * 1024, FILE_MIME_TYPES); }
export function validateAgent(input: unknown): asserts input is EncodedAudioInput { validateEncodedAudio(input, 8 * 1024 * 1024, AGENT_MIME_TYPES); }
export const MAX_STREAM_DURATION_MS = 300000;
export const MAX_STREAM_WRITE_BYTES = 480000;
export const DEFAULT_STREAM_IDLE_MS = 1500;
// Raw PCM16 mono at a caller-declared rate; bounded like every other source, with a longer ceiling.
export function validateStream(input: unknown): asserts input is StreamInput {
  duration(isRecord(input) ? input.maxDurationMs : undefined, MAX_STREAM_DURATION_MS);
  if (!isRecord(input) || !Object.keys(input).every((key) => ['sampleRate', 'maxDurationMs', 'idleMs'].includes(key))
    || typeof input.sampleRate !== 'number' || !Number.isInteger(input.sampleRate) || input.sampleRate < 8000 || input.sampleRate > 48000
    || (input.idleMs !== undefined && (typeof input.idleMs !== 'number' || !Number.isInteger(input.idleMs) || input.idleMs < 250 || input.idleMs > 10000))) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
export function validateStreamWrite(input: unknown): asserts input is { pcm: Uint8Array } {
  if (!isRecord(input) || !(input.pcm instanceof Uint8Array) || input.pcm.byteLength < 2 || input.pcm.byteLength % 2 || input.pcm.byteLength > MAX_STREAM_WRITE_BYTES) {
    throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  }
}
// The bridge carries stream PCM as base64; decode to little-endian samples on the far side.
function decodeStreamSamples(input: unknown): Int16Array {
  if (!isRecord(input) || typeof input.data !== 'string' || !input.data.length || input.data.length > Math.ceil(MAX_STREAM_WRITE_BYTES / 3) * 4
    || input.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data)) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  const binary = atob(input.data);
  if (binary.length < 2 || binary.length % 2) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
  const samples = new Int16Array(binary.length / 2);
  for (let i = 0; i < samples.length; i++) {
    const value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
    samples[i] = value >= 0x8000 ? value - 0x10000 : value;
  }
  return samples;
}
const PUBLIC_APP_ID = '938de3e8055e42b281bb8c6f69c21f78';

export type AudioTimer = NodeJS.Timeout | number | symbol;
export interface MediaEngineOptions<Decoded extends { duration: number }> {
  sdk: MediaSdk<Decoded>;
  createReceive(onPcm: (pcm: Int16Array) => void, onFailure: () => void): Promise<BrowserReceive>;
  decodeAudio(bytes: Uint8Array, mimeType: string): Promise<Decoded>;
  createStream?(options: BrowserStreamOptions): Promise<BrowserStream>;
  notify?: AudioNotify;
  schedule?: (callback: () => void, milliseconds: number) => AudioTimer;
  cancelTimer?: (timer: AudioTimer) => unknown;
}
function cancelScheduledTimer(timer: AudioTimer) { if (typeof timer !== 'symbol') clearTimeout(timer); }
// Dependencies are explicit so isolated state-machine tests never need device permission.
export function createMediaEngine<Decoded extends { duration: number }>({ sdk, createReceive, decodeAudio, createStream, notify = () => {}, schedule = setTimeout, cancelTimer = cancelScheduledTimer }: MediaEngineOptions<Decoded>): MediaEngine {
  let client: RtcClient | null = null, receive: BrowserReceive | null = null;
  let connected = false, allowed = false, permissionState: AudioPermissionState = 'disconnected';
  let current: LocalAudioTrack | null = null, starting = false, source: AudioSource | null = null, epoch = 0, timer: AudioTimer | null = null, stopping: Promise<void> | null = null;
  let failed = false;
  let sink: BrowserStream | null = null, sinkRate = 0;
  const remotes = new Map<string, ReceiveNode>();
  const remoteVersions = new Map<string, symbol>();
  const ring = new PcmRing();
  function state(): AudioMediaState { return { connected, publishing: current !== null && source !== null, source, canPublish: connected && allowed && !failed, remoteAudioUsers: Array.from(remotes.keys(), Number), permissionState }; }
  function emit() { try { notify({ type: 'state', state: state() }); } catch {} }
  function release(track: LocalAudioTrack | undefined | null) {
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
  function check(ticket: number) {
    if (ticket !== epoch) throw new AudioRuntimeError('AUDIO_CANCELLED');
    assertReady();
  }
  async function stopPublishing() {
    epoch++;
    if (timer !== null) { cancelTimer(timer); timer = null; }
    const track = current, stream = sink;
    current = null;
    source = null;
    sink = null;
    // Close the physical device BEFORE any network await, including failed unpublish.
    release(track);
    // Queued stream audio is discarded with its context; nothing unheard survives a stop.
    void stream?.close().catch(() => {});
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
  async function invalidate(reason: string, revoked = false) {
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
  async function setPermission(canPublish: unknown, { revoked = false } = {}) {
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
  const levels = new Map<string, () => number>();
  const tracks = new Map<string, MediaStreamTrack>();
  // Per-member audio, kept only while that member is making sound (plus a
  // short lead-in and tail), so silence from open microphones is never carried.
  const VOICE_LEVEL = 0.12, VOICE_TAIL_MS = 600, VOICE_LEAD = Math.floor(SAMPLE_RATE * 0.3), VOICE_MAX = SAMPLE_RATE * 6;
  interface Voice { tap: { disconnect(): void }; lead: Int16Array[]; leadSamples: number; kept: Int16Array[]; keptSamples: number; loudAt: number }
  const voices = new Map<string, Voice>();
  let wantVoices = false;
  function hearVoice(key: string, pcm: Int16Array) {
    const voice = voices.get(key);
    if (!voice || !wantVoices || ignored.has(key)) return;
    const level = levels.get(key)?.() ?? 0;
    const now = Date.now();
    if (level >= VOICE_LEVEL) {
      if (now - voice.loudAt > VOICE_TAIL_MS && voice.lead.length) { voice.kept.push(...voice.lead); voice.keptSamples += voice.leadSamples; }
      voice.loudAt = now;
    }
    if (now - voice.loudAt <= VOICE_TAIL_MS) {
      voice.kept.push(pcm); voice.keptSamples += pcm.length;
      voice.lead = []; voice.leadSamples = 0;
      while (voice.keptSamples > VOICE_MAX && voice.kept.length > 1) voice.keptSamples -= voice.kept.shift()!.length;
    } else {
      voice.lead.push(pcm); voice.leadSamples += pcm.length;
      while (voice.leadSamples > VOICE_LEAD && voice.lead.length > 1) voice.leadSamples -= voice.lead.shift()!.length;
    }
  }
  function base64(samples: Int16Array): string {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    let binary = '';
    for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
    return btoa(binary);
  }
  function takeVoices(): { uid: number; data: string }[] {
    const taken: { uid: number; data: string }[] = [];
    for (const [key, voice] of voices) {
      if (!voice.keptSamples) continue;
      const joined = new Int16Array(voice.keptSamples);
      let at = 0;
      for (const piece of voice.kept) { joined.set(piece, at); at += piece.length; }
      voice.kept = []; voice.keptSamples = 0;
      taken.push({ uid: Number(key), data: base64(joined) });
    }
    return taken;
  }
  let ignored = new Set<string>();
  /** Take the named members out of the mix, and put back anyone no longer named. */
  function ignore(uids: number[]) {
    const next = new Set(uids.map(String));
    if (next.size === ignored.size && [...next].every((key) => ignored.has(key))) return;
    ignored = next;
    for (const [key, media] of tracks) {
      const node = remotes.get(key);
      if (ignored.has(key) && node) { try { node.disconnect(); } catch {} remotes.delete(key); }
      else if (!ignored.has(key) && !node && receive) { try { remotes.set(key, receive.attach(media)); } catch {} }
    }
    receive?.setActive(remotes.size > 0);
  }
  function detach(uid: string | number) {
    const key = String(uid);
    remoteVersions.delete(key);
    const remote = remotes.get(String(uid));
    try { remote?.disconnect(); } catch {}
    remotes.delete(String(uid));
    levels.delete(key);
    tracks.delete(key);
    try { voices.get(key)?.tap.disconnect(); } catch {}
    voices.delete(key);
    receive?.setActive(remotes.size > 0);
    emit();
  }
  async function connect({ channel, userId, rtcToken, initialUsers }: Pick<ConnectionInput, 'channel' | 'userId' | 'rtcToken' | 'initialUsers'>) {
    if (client) throw new AudioRuntimeError('AUDIO_BUSY');
    const ticket = ++epoch;
    let phase = 'create-client';
    try {
      sdk.setLogLevel(4);
      sdk.disableLogUpload();
      client = sdk.createClient({ mode: 'live', codec: 'vp8' });
      phase = 'receive-setup';
      receive = await createReceive((pcm) => ring.push(pcm), () => { void invalidate('receive-failed'); });
      if (ticket !== epoch) throw new AudioRuntimeError('AUDIO_CANCELLED');
      const subscribeRemote = (user: RemoteAudioUser, mediaType: string) => {
        const uid = Number(user.uid);
        if (mediaType !== 'audio' || failed || !Number.isSafeInteger(uid) || uid < 1 || uid > 4294967295 || !/^\d+$/.test(String(user.uid))) return;
        const key = String(user.uid);
        const version = Symbol();
        remoteVersions.set(key, version);
        const rtc = client;
        if (!rtc) return;
        void (async () => {
          try {
            await rtc.subscribe(user, 'audio');
            if (failed || rtc !== client || !connected || remoteVersions.get(key) !== version || user.hasAudio === false) return;
            detach(user.uid);
            remoteVersions.set(key, version);
            if (!receive || !user.audioTrack) throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
            const media = user.audioTrack.getMediaStreamTrack();
            tracks.set(key, media);
            const tap = receive.tap?.(media, (pcm) => hearVoice(key, pcm));
            if (tap) voices.set(key, { tap, lead: [], leadSamples: 0, kept: [], keptSamples: 0, loudAt: 0 });
            // An ignored member is subscribed but never mixed in: their audio
            // does not reach the consumer, and they are never "speaking".
            if (!ignored.has(key)) remotes.set(key, receive.attach(media));
            const track = user.audioTrack;
            levels.set(key, () => { try { return Number(track.getVolumeLevel?.() ?? 0); } catch { return 0; } });
            receive.setActive(remotes.size > 0);
            emit();
          } catch {
            if (!failed && rtc === client && remoteVersions.get(key) === version && user.hasAudio !== false) await invalidate('receive-failed');
          }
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
  async function start(kind: AudioSource, raw: unknown) {
    assertReady();
    const rtc = client;
    if (!rtc) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (starting || current || stopping) throw new AudioRuntimeError('AUDIO_BUSY');
    const buffered = kind !== 'microphone';
    if (kind === 'agent') validateAgent(raw);
    else if (buffered) validateFile(raw);
    else duration(isRecord(raw) ? raw.maxDurationMs : undefined);
    // Each source branch above validates the fields consumed by that source.
    const input = raw as EncodedAudioInput | MicrophoneInput;
    starting = true;
    const ticket = ++epoch;
    let track: LocalAudioTrack | undefined;
    timer = schedule(() => { void stopPublishing().catch(() => {}); }, input.maxDurationMs);
    let phase = buffered ? `decode-${kind}` : 'open-microphone';
    try {
      if (buffered && 'bytes' in input) {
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
      await rtc.setClientRole('host');
      check(ticket);
      phase = 'publish-track';
      await rtc.publish([track]);
      check(ticket);
      if (buffered) {
        phase = `start-${kind}`;
        if (!track.startProcessAudioBuffer) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED');
        track.startProcessAudioBuffer({ loop: false });
      }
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
  async function publishAgentStream(raw: unknown) {
    assertReady();
    const rtc = client;
    if (!rtc) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (starting || current || stopping) throw new AudioRuntimeError('AUDIO_BUSY');
    validateStream(raw);
    const input = raw;
    if (!createStream) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED', { component: 'agent', phase: 'create-agent-stream', reason: 'not-supported' });
    starting = true;
    const ticket = ++epoch;
    let track: LocalAudioTrack | undefined, stream: BrowserStream | undefined;
    timer = schedule(() => { void stopPublishing().catch(() => {}); }, input.maxDurationMs);
    let phase = 'create-agent-stream';
    try {
      const opened = stream = await createStream({
        sampleRate: input.sampleRate, idleMs: input.idleMs ?? DEFAULT_STREAM_IDLE_MS,
        // A drained or faulted stream ends its own publication; the caller starts another to speak again.
        onIdle: () => { if (sink === opened) void stopPublishing().catch(() => {}); },
      });
      check(ticket);
      phase = 'create-agent-track';
      const created = track = await sdk.createCustomAudioTrack({ mediaStreamTrack: opened.track });
      check(ticket);
      current = created; sink = opened; sinkRate = input.sampleRate;
      const media = created.getMediaStreamTrack();
      media.addEventListener?.('ended', () => { if (current === created) void stopPublishing().catch(() => {}); });
      created.on('track-ended', () => { if (current === created) void stopPublishing().catch(() => {}); });
      phase = 'host-role';
      await rtc.setClientRole('host');
      check(ticket);
      phase = 'publish-track';
      await rtc.publish([created]);
      check(ticket);
      source = 'agent';
      opened.arm();
      emit();
      return state();
    } catch (error) {
      release(track);
      if (stream && sink !== stream) await stream.close().catch(() => {});
      await stopPublishing().catch(() => {});
      throw safeAudioError(error, 'AUDIO_PUBLISH_FAILED', { component: 'agent', phase, maxDurationMs: input.maxDurationMs });
    } finally { starting = false; }
  }
  function writeAgentAudio(raw: unknown): StreamWrite {
    if (!connected || failed) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (!allowed) throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED');
    if (!sink || source !== 'agent') throw new AudioRuntimeError('AUDIO_STREAM_CLOSED');
    const buffered = sink.write(decodeStreamSamples(raw));
    if (buffered < 0) throw new AudioRuntimeError('AUDIO_STREAM_OVERFLOW');
    return { bufferedMs: buffered * 1000 / sinkRate };
  }
  // Who is audible right now: the RTC uid is the room member's id, so this is
  // the only identity the mixed PCM does not carry.
  function speakingNow(): { uid: number; level: number }[] {
    const heard: { uid: number; level: number }[] = [];
    for (const [key, level] of levels) {
      if (ignored.has(key)) continue;
      const value = level();
      if (Number.isFinite(value) && value >= 0.12) heard.push({ uid: Number(key), level: Math.min(1, Math.round(value * 100) / 100) });
    }
    return heard.sort((a, b) => b.level - a.level).slice(0, 8);
  }
  function readFrames({ maxDurationMs = 1000, ignore: muted, voices: perMember }: { maxDurationMs?: number; ignore?: number[]; voices?: boolean } = {}): ReceiveFrames {
    duration(maxDurationMs, 5000);
    if (!connected || failed) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (muted) ignore(muted);
    if (wantVoices !== (perMember === true)) { wantVoices = perMember === true; if (!wantVoices) for (const voice of voices.values()) { voice.kept = []; voice.keptSamples = 0; voice.lead = []; voice.leadSamples = 0; } }
    const own = wantVoices ? takeVoices() : undefined;
    const speakers = speakingNow();
    const droppedDurationMs = ring.takeDroppedSamples() * 1000 / SAMPLE_RATE;
    const samples = ring.read(Math.floor(maxDurationMs * SAMPLE_RATE / 1000));
    if (!samples.length) return { available: false, format: 'pcm16', sampleRate: SAMPLE_RATE, channels: 1, durationMs: 0, droppedDurationMs, data: '', speakers, voices: own };
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { available: true, format: 'pcm16', sampleRate: SAMPLE_RATE, channels: 1, durationMs: samples.length * 1000 / SAMPLE_RATE, droppedDurationMs, data: btoa(binary), speakers, voices: own };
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
  return { connect, state, setPermission, invalidate, readFrames, publishFile: (input: unknown) => start('file', input), publishAgent: (input: unknown) => start('agent', input), publishMicrophone: (input: unknown) => start('microphone', input), publishAgentStream, writeAgentAudio, stopPublishing, disconnect };
}

export async function createBrowserReceive(onPcm: (pcm: Int16Array) => void, workletUrl: URL, onFailure: () => void): Promise<BrowserReceive> {
  const context = new AudioContext();
  try {
    if (!Number.isFinite(context.sampleRate) || context.sampleRate < SAMPLE_RATE) throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
    await context.audioWorklet.addModule(workletUrl.href);
    const processor = new AudioWorkletNode(context, 'clubhouse-receive', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1 });
    let processingFailed = false;
    processor.onprocessorerror = () => {
      if (processingFailed) return;
      processingFailed = true;
      processor.port.onmessage = null;
      onFailure();
    };
    const silent = context.createGain();
    silent.gain.value = 0;
    processor.connect(silent).connect(context.destination);
    processor.port.onmessage = ({ data }: MessageEvent<unknown>) => { if (data instanceof Int16Array) onPcm(data); };
    await context.resume();
    if (context.state !== 'running' || processingFailed) throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
    const sources = new Set<{ track: MediaStreamTrack; node: MediaStreamAudioSourceNode }>();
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
      tap(track, onVoice) {
        // The same worklet, one instance per member, so each voice arrives
        // resampled exactly as the mix is and can be transcribed by itself.
        const source = context.createMediaStreamSource(new MediaStream([track]));
        const own = new AudioWorkletNode(context, 'clubhouse-receive', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1 });
        own.port.onmessage = ({ data }: MessageEvent<unknown>) => { if (data instanceof Int16Array) onVoice(data); };
        source.connect(own);
        own.connect(silent);
        own.port.postMessage(true);
        return { disconnect() { own.port.onmessage = null; try { source.disconnect(); own.disconnect(); } catch {} } };
      },
      setActive(active) { enabled = active; update(); },
      async close() {
        for (const { track, node } of sources) {
          node.disconnect();
          for (const event of ['mute', 'unmute', 'ended']) track.removeEventListener(event, update);
        }
        sources.clear();
        processor.onprocessorerror = null; processor.port.onmessage = null; processor.disconnect(); silent.disconnect(); await context.close();
      },
    };
  } catch { await context.close().catch(() => {}); throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED'); }
}
export async function createBrowserStream({ sampleRate, idleMs, onIdle }: BrowserStreamOptions, workletUrl: URL): Promise<BrowserStream> {
  // The context runs at the caller's rate, so samples are played as written with no resampling here.
  const context = new AudioContext({ sampleRate });
  try {
    if (context.sampleRate !== sampleRate) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED');
    await context.audioWorklet.addModule(workletUrl.href);
    const node = new AudioWorkletNode(context, 'clubhouse-publish', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    const destination = context.createMediaStreamDestination();
    node.connect(destination);
    const limit = MAX_STREAM_BUFFER_MS * sampleRate / 1000;
    let written = 0, played = 0, ended = false;
    const finish = () => { if (!ended) { ended = true; onIdle(); } };
    node.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (data === 'idle') finish();
      else if (typeof data === 'number' && data >= played && data <= written) played = data;
    };
    node.onprocessorerror = finish;
    await context.resume();
    const track = destination.stream.getAudioTracks()[0];
    if (context.state !== 'running' || !track) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED');
    return {
      track,
      arm() { node.port.postMessage(idleMs); },
      write(pcm) {
        if (ended) return -1;
        if (written - played + pcm.length > limit) return -1;
        written += pcm.length;
        node.port.postMessage(pcm, [pcm.buffer]);
        return written - played;
      },
      async close() {
        ended = true;
        node.onprocessorerror = null; node.port.onmessage = null; node.disconnect();
        try { track.stop(); } catch {}
        await context.close();
      },
    };
  } catch (error) { await context.close().catch(() => {}); throw error instanceof AudioRuntimeError ? error : new AudioRuntimeError('AUDIO_PUBLISH_FAILED'); }
}
export async function decodeBrowserAudio(bytes: Uint8Array): Promise<AudioBuffer> {
  const context = new AudioContext();
  try {
    // Web Audio requires an owned ArrayBuffer, including when the caller used a shared view.
    return await context.decodeAudioData(Uint8Array.from(bytes).buffer);
  }
  finally { await context.close(); }
}

export interface MediaEngine {
  connect(input: Pick<ConnectionInput, 'channel' | 'userId' | 'rtcToken' | 'initialUsers'>): Promise<AudioMediaState>;
  state(): AudioMediaState;
  setPermission(canPublish: unknown, options?: { revoked?: boolean }): Promise<AudioMediaState>;
  invalidate(reason: string, revoked?: boolean): Promise<void>;
  readFrames(input?: { maxDurationMs?: number; ignore?: number[]; voices?: boolean }): ReceiveFrames;
  publishFile(input: unknown): Promise<AudioMediaState>;
  publishAgent(input: unknown): Promise<AudioMediaState>;
  publishMicrophone(input: unknown): Promise<AudioMediaState>;
  publishAgentStream(input: unknown): Promise<AudioMediaState>;
  writeAgentAudio(input: unknown): StreamWrite;
  stopPublishing(): Promise<AudioMediaState>;
  disconnect(): Promise<AudioMediaState>;
}
export async function callMediaEngine(engine: MediaEngine, method: AudioBridgeMethod, input?: unknown): Promise<AudioBridgeValue> {
  switch (method) {
    case 'connect':
      validateMediaConnection(input);
      return engine.connect(input);
    case 'setPermission': return isRecord(input) ? engine.setPermission(input.canPublish, { revoked: input.revoked === true }) : engine.setPermission(input);
    case 'invalidate':
      if (typeof input !== 'string') throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
      return engine.invalidate(input);
    case 'readFrames':
      if (input !== undefined && !isRecord(input)) throw new AudioRuntimeError('INVALID_AUDIO_INPUT');
      return engine.readFrames({
        maxDurationMs: duration(isRecord(input) ? input.maxDurationMs ?? 1000 : 1000, 5000),
        voices: isRecord(input) && input.voices === true,
        ignore: isRecord(input) && Array.isArray(input.ignore) && input.ignore.length <= 200 && input.ignore.every((uid: unknown) => typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) ? input.ignore as number[] : undefined,
      });
    case 'publishFile': return engine.publishFile(input);
    case 'publishAgent': return engine.publishAgent(input);
    case 'publishMicrophone': return engine.publishMicrophone(input);
    case 'publishAgentStream': return engine.publishAgentStream(input);
    case 'writeAgentAudio': return engine.writeAgentAudio(input);
    case 'stopPublishing': return engine.stopPublishing();
    case 'disconnect': return engine.disconnect();
  }
}
