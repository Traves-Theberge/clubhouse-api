export type AudioSource = 'file' | 'agent' | 'microphone';
export type AudioPermissionState = 'disconnected' | 'speaker' | 'audience' | 'reconnect-required';
export interface AudioMediaState {
  connected: boolean;
  publishing: boolean;
  source: AudioSource | null;
  canPublish: boolean;
  remoteAudioUsers: number[];
  permissionState: AudioPermissionState;
}
export interface ConnectionInput {
  channel: string;
  userId: number;
  rtcToken: string;
  pubnubToken: string;
  initialUsers: { user_id: number; is_speaker: boolean }[];
}
export interface EncodedAudioInput { bytes: Uint8Array; mimeType: string; maxDurationMs: number }
export interface MicrophoneInput { maxDurationMs: number }
export interface ReceiveFrames {
  available: boolean;
  format: 'pcm16';
  sampleRate: 16000;
  channels: 1;
  durationMs: number;
  droppedDurationMs: number;
  data: string;
}
export interface AudioDiagnostics {
  component?: string;
  phase?: string;
  reason?: string;
  browserError?: 'NotAllowedError' | 'NotFoundError' | 'NotReadableError' | 'NotSupportedError' | 'EncodingError' | 'AbortError';
  sdkCode?: 'PERMISSION_DENIED' | 'DEVICE_NOT_FOUND' | 'NOT_READABLE' | 'UID_CONFLICT' | 'TOKEN_EXPIRE' | 'NETWORK_ERROR' | 'NETWORK_TIMEOUT' | 'NOT_SUPPORTED';
  maxDurationMs?: number;
  decodedDurationMs?: number;
}
export type AudioEvent = { type: 'state'; state: AudioMediaState } | { type: 'permission-revoked' | 'disconnected'; reason: string };
export type AudioNotify = (event: AudioEvent) => unknown;
export type AudioLifecycleCallback = (event: { reason: string }) => unknown;
export interface AudioRuntimeOptions { onPermissionRevoked?: AudioLifecycleCallback; onDisconnected?: AudioLifecycleCallback }
export interface AudioRuntime {
  connect(input: ConnectionInput): Promise<AudioMediaState>;
  state(): AudioMediaState;
  readFrames(input?: { maxDurationMs?: number }): Promise<ReceiveFrames>;
  publishFile(input: EncodedAudioInput): Promise<AudioMediaState>;
  publishAgent(input: EncodedAudioInput): Promise<AudioMediaState>;
  publishMicrophone(input: MicrophoneInput): Promise<AudioMediaState>;
  stopPublishing(): Promise<AudioMediaState>;
  disconnect(): Promise<AudioMediaState>;
}
export interface LocalMediaTrack { stop(): void; addEventListener?(event: 'ended', listener: () => void): void }
export interface LocalAudioTrack {
  getMediaStreamTrack(): LocalMediaTrack;
  close(): void;
  stop?(): void;
  stopProcessAudioBuffer?(): void;
  startProcessAudioBuffer?(options: { loop: false }): void;
  on(event: 'track-ended', listener: () => void): unknown;
  on(event: 'source-state-change', listener: (next: string) => void): unknown;
}
export interface RemoteAudioUser { uid: string | number; hasAudio?: boolean; audioTrack?: { getMediaStreamTrack(): MediaStreamTrack } }
export interface RtcClient {
  remoteUsers?: RemoteAudioUser[];
  setClientRole(role: 'host' | 'audience'): Promise<unknown>;
  join(appId: string, channel: string, token: string, uid: number): Promise<unknown>;
  leave(): Promise<unknown>;
  publish(tracks: LocalAudioTrack[]): Promise<unknown>;
  unpublish(tracks: LocalAudioTrack[]): Promise<unknown>;
  subscribe(user: RemoteAudioUser, mediaType: 'audio'): Promise<unknown>;
  removeAllListeners(): void;
  on(event: 'user-published' | 'user-unpublished', listener: (user: RemoteAudioUser, mediaType: string) => void): unknown;
  on(event: 'user-left', listener: (user: RemoteAudioUser) => void): unknown;
  on(event: 'connection-state-change', listener: (next: string, previous: string, reason?: string) => void): unknown;
  on(event: 'token-privilege-will-expire' | 'token-privilege-did-expire', listener: () => void): unknown;
}
export interface MediaSdk<Decoded extends { duration: number }> {
  setLogLevel(level: number): void;
  disableLogUpload(): void;
  createClient(options: { mode: 'live'; codec: 'vp8' }): RtcClient;
  createMicrophoneAudioTrack(): Promise<LocalAudioTrack>;
  createBufferSourceAudioTrack(options: { source: Decoded }): Promise<LocalAudioTrack>;
}
export interface ReceiveNode { disconnect(): void }
export interface BrowserReceive {
  attach(track: MediaStreamTrack): ReceiveNode;
  setActive(active: boolean): void;
  close(): Promise<void>;
}
export type AudioBridgeMethod = 'connect' | 'setPermission' | 'invalidate' | 'readFrames' | 'publishFile' | 'publishAgent' | 'publishMicrophone' | 'stopPublishing' | 'disconnect';
export type AudioBridgeValue = AudioMediaState | ReceiveFrames | void;
export interface AudioBridge { call(method: AudioBridgeMethod, input?: unknown): Promise<AudioBridgeValue>; close(): Promise<void> }
export type AudioBridgeResult = { ok: true; value: AudioBridgeValue } | { ok: false; code: string; diagnostics: AudioDiagnostics };
export interface ControlListener {
  message(event: { channel: string; message: unknown }): void;
  status(status: { category: string; error?: boolean | string }): void;
}
export interface ControlClient {
  addListener(listener: ControlListener): void;
  subscribe(options: { channels: string[]; withPresence: false }): void;
  removeAllListeners(): void;
  unsubscribeAll(): void;
  destroy(offline: boolean): void;
}
export interface ControlConfiguration {
  subscribeKey: string; userId: string; authKey: string; origin: string; ssl: boolean;
  restore: boolean; autoNetworkDetection: boolean; enableEventEngine: boolean;
  maintainPresenceState: boolean; suppressLeaveEvents: boolean; logVerbosity: boolean;
  retryConfiguration: { shouldRetry(): boolean; getDelay(): number; validate(): void };
}
