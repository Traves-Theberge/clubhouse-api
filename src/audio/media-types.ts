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
export interface StreamInput { sampleRate: number; maxDurationMs: number; idleMs?: number }
export interface StreamWriteInput { pcm: Uint8Array }
export interface StreamWrite { bufferedMs: number }
export interface ReceiveFrames {
  available: boolean;
  format: 'pcm16';
  sampleRate: 16000;
  channels: 1;
  durationMs: number;
  droppedDurationMs: number;
  data: string;
  /** Remote uids with audible level at the moment of this read, loudest first. Absent on older bridges. */
  speakers?: { uid: number; level: number }[];
  /** Each audible member's own PCM16 (same rate, base64), when asked for with `voices`. Only while they are making sound. */
  voices?: { uid: number; data: string }[];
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
/** A room-wide control message about a member: who joined, left, or changed role. */
export interface RoomMemberEvent { action: string; userId: number; profile?: Record<string, unknown> }
/**
 * Any other room-wide control message: an emoji or GIF reaction, a chat message, a reaction to one, a title change,
 * and whatever the apps send that this client has no name for yet. `fields` is the message's own plain values, cut
 * short, with anything that looks like a credential left out. Display only.
 */
export interface RoomSignalEvent { action: string; userId: number; fields: Record<string, string | number | boolean> }
export interface AudioRuntimeOptions { onPermissionRevoked?: AudioLifecycleCallback; onDisconnected?: AudioLifecycleCallback; onRoomMember?: (event: RoomMemberEvent) => void; onRoomSignal?: (event: RoomSignalEvent) => void }
export interface AudioRuntime {
  connect(input: ConnectionInput): Promise<AudioMediaState>;
  state(): AudioMediaState;
  readFrames(input?: { maxDurationMs?: number; ignore?: number[]; voices?: boolean }): Promise<ReceiveFrames>;
  publishFile(input: EncodedAudioInput): Promise<AudioMediaState>;
  publishAgent(input: EncodedAudioInput): Promise<AudioMediaState>;
  publishMicrophone(input: MicrophoneInput): Promise<AudioMediaState>;
  publishAgentStream(input: StreamInput): Promise<AudioMediaState>;
  writeAgentAudio(input: StreamWriteInput): Promise<StreamWrite>;
  stopPublishing(): Promise<AudioMediaState>;
  disconnect(): Promise<AudioMediaState>;
}
export type AudioBridgeMethod = 'connect' | 'setPermission' | 'invalidate' | 'readFrames' | 'publishFile' | 'publishAgent' | 'publishMicrophone' | 'publishAgentStream' | 'writeAgentAudio' | 'stopPublishing' | 'disconnect';
export type AudioBridgeValue = AudioMediaState | ReceiveFrames | StreamWrite | void;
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
