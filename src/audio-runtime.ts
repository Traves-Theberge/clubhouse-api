import PubNub from 'pubnub';
import { createBrowserBridge } from './audio/browser-bridge.js';
import { createAudioController } from './audio/controller.js';
import type { AudioRuntime, AudioRuntimeOptions } from './audio/media-types.js';
export type { AudioRuntime, AudioMediaState, ConnectionInput, EncodedAudioInput, ReceiveFrames, AudioRuntimeOptions, AudioDiagnostics, AudioLifecycleCallback, AudioNotify, AudioEvent } from './audio/media-types.js';

export function createAudioRuntime({ onPermissionRevoked, onDisconnected, onRoomMember, onRoomSignal }: AudioRuntimeOptions = {}): AudioRuntime {
  return createAudioController({
    createBridge: createBrowserBridge,
    createPubNub: (configuration) => new PubNub(configuration),
    onPermissionRevoked,
    onDisconnected,
    onRoomMember,
    onRoomSignal,
  });
}
