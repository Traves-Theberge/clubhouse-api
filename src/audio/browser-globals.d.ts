import type { AudioBridgeMethod, AudioBridgeResult, AudioEvent } from './media-types.js';
import type { MediaSdk } from './browser-types.js';

declare global {
  interface Window {
    AgoraRTC: MediaSdk<AudioBuffer>;
    audioBridgeReady?: boolean;
    audioBridgeEvent(event: AudioEvent): Promise<void>;
    audioBridgeCall(method: AudioBridgeMethod, input?: unknown): Promise<AudioBridgeResult>;
  }
  abstract class AudioWorkletProcessor {
    readonly port: MessagePort;
    constructor();
    abstract process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
  }
  const sampleRate: number;
  function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;
}
