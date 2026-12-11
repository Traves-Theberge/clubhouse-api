// Keep SDK/DOM boundaries separate so public Node consumers do not require lib.dom.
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
export interface RemoteAudioUser { uid: string | number; hasAudio?: boolean; audioTrack?: { getMediaStreamTrack(): MediaStreamTrack; getVolumeLevel?(): number } }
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
  createCustomAudioTrack(options: { mediaStreamTrack: MediaStreamTrack }): LocalAudioTrack | Promise<LocalAudioTrack>;
}
export interface ReceiveNode { disconnect(): void }
export interface BrowserReceive {
  attach(track: MediaStreamTrack): ReceiveNode;
  /** One member's audio on its own, beside the mix. Optional: a receive without it yields the mix only. */
  tap?(track: MediaStreamTrack, onPcm: (pcm: Int16Array) => void): ReceiveNode;
  setActive(active: boolean): void;
  close(): Promise<void>;
}
export interface BrowserStreamOptions { sampleRate: number; idleMs: number; onIdle(): void }
export interface BrowserStream {
  track: MediaStreamTrack;
  // Starts the idle clock; called once the track is actually published.
  arm(): void;
  // Returns samples still buffered after this write, or -1 when the bounded buffer would overflow.
  write(pcm: Int16Array): number;
  close(): Promise<void>;
}
