import PubNub from 'pubnub';
import { createBrowserBridge } from './audio/browser-bridge.mjs';
import { createAudioController } from './audio/controller.mjs';

export function createAudioRuntime({ onPermissionRevoked, onDisconnected } = {}) {
  return createAudioController({
    createBridge: createBrowserBridge,
    createPubNub: (configuration) => new PubNub(configuration),
    onPermissionRevoked,
    onDisconnected,
  });
}
