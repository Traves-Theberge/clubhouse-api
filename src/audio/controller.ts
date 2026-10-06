import { AudioRuntimeError, safeAudioError, validateConnection, validateFile, validateAgent, duration, isRecord, isAudioState, isReceiveFrames } from './media-engine.js';
import type { AudioMediaState, AudioRuntime, AudioRuntimeOptions, AudioLifecycleCallback, AudioNotify, AudioEvent, AudioBridge, AudioBridgeMethod, ControlClient, ControlConfiguration, ControlListener, ReceiveFrames } from './media-types.js';

export const disconnectedState = (): AudioMediaState => ({ connected: false, publishing: false, source: null, canPublish: false, remoteAudioUsers: [], permissionState: 'disconnected' });
const PUBLIC_SUBSCRIBE_KEY = 'sub-c-a4abea84-9ca3-11ea-8e71-f2b83ac9263d';
const NO_RETRY = Object.freeze({ shouldRetry: () => false, getDelay: () => 0, validate() {} });

export interface AudioControllerOptions extends AudioRuntimeOptions {
  createBridge(notify: AudioNotify): Promise<AudioBridge>;
  createPubNub(configuration: ControlConfiguration): ControlClient;
}
// Transport and control SDK boundaries are injectable only in this internal module.
export function createAudioController({ createBridge, createPubNub, onPermissionRevoked, onDisconnected }: AudioControllerOptions): AudioRuntime {
  let bridge: AudioBridge | null = null, control: ControlClient | null = null, cache = disconnectedState(), connecting = false;
  let generation = 0, controlReady = false, needsReconnect = false, speaker = false, userId: number | undefined, topics: string[] = [];
  let pendingSubscriptionReject: ((error: AudioRuntimeError) => void) | null = null, pendingSubscriptionTimer: NodeJS.Timeout | undefined;
  const state = () => ({ ...cache, remoteAudioUsers: [...cache.remoteAudioUsers], publishing: cache.publishing && controlReady && speaker && !needsReconnect, source: controlReady && speaker && !needsReconnect ? cache.source : null, canPublish: cache.canPublish && controlReady && speaker && !needsReconnect });
  function callback(fn: AudioLifecycleCallback | undefined, reason: string) { try { const result = fn?.({ reason }); Promise.resolve(result).catch(() => {}); } catch {} }
  function closeControl() {
    controlReady = false;
    const instance = control;
    control = null;
    try { instance?.removeAllListeners(); } catch {}
    try { instance?.unsubscribeAll(); } catch {}
    try { instance?.destroy(true); } catch {}
  }
  function receiveEvent(event: AudioEvent, ticket: number) {
    if (ticket !== generation) return;
    if (event.type === 'state') cache = event.state;
    else if (event.type === 'permission-revoked') callback(onPermissionRevoked, 'stage-permission-revoked');
    else if (event.type === 'disconnected') {
      if (needsReconnect) return;
      needsReconnect = true;
      cache = { ...cache, connected: false, publishing: false, source: null, canPublish: false, permissionState: 'reconnect-required' };
      closeControl();
      callback(onDisconnected, 'audio-disconnected');
    }
  }
  function invoke(method: 'readFrames', input?: unknown): Promise<ReceiveFrames>;
  function invoke(method: Exclude<AudioBridgeMethod, 'readFrames' | 'invalidate'>, input?: unknown): Promise<AudioMediaState>;
  async function invoke(method: AudioBridgeMethod, input?: unknown) {
    if (!bridge) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    try {
      const result = await bridge.call(method, input);
      if (method === 'readFrames') {
        if (!isReceiveFrames(result)) throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
        return result;
      }
      if (!isAudioState(result)) throw new AudioRuntimeError('AUDIO_CONNECT_FAILED');
      return result;
    }
    catch (error) { throw safeAudioError(error, method.startsWith('publish') ? 'AUDIO_PUBLISH_FAILED' : 'AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: method }); }
  }
  function loseControl() {
    if (needsReconnect) return;
    needsReconnect = true;
    cache = { ...cache, connected: false, publishing: false, source: null, canPublish: false, permissionState: 'reconnect-required' };
    const media = bridge;
    closeControl();
    pendingSubscriptionReject?.(new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'pubnub', phase: 'control-subscribe', reason: 'control-subscription-failed' }));
    if (media) void media.call('invalidate', 'control-disconnected').catch(() => {});
    callback(onDisconnected, 'control-disconnected');
  }
  function controlMessage(event: Parameters<ControlListener['message']>[0]) {
    if (!controlReady || needsReconnect || !topics.includes(event.channel)) return;
    const message = event.message;
    if (!isRecord(message)) return;
    if (message.action === 'end_channel') { loseControl(); return; }
    const targeted = event.channel === topics[1];
    const profile = isRecord(message.user_profile) ? message.user_profile : undefined;
    const id = message.action === 'join_channel' || message.action === 'add_speaker' ? profile?.user_id : message.user_id;
    if (id !== userId && !(message.action === 'uninvite_speaker' && targeted)) return;
    if (message.action === 'leave_channel') { loseControl(); return; }
    if (message.action === 'add_speaker' || message.action === 'join_channel') {
      if (message.action === 'join_channel' && profile?.is_speaker !== true) return;
      speaker = true;
      if (bridge && cache.connected) void invoke('setPermission', true).catch(loseControl);
    } else if (message.action === 'remove_speaker' || message.action === 'uninvite_speaker') {
      speaker = false;
      cache = { ...cache, canPublish: false, publishing: false, source: null, permissionState: 'audience' };
      if (bridge) void invoke('setPermission', { canPublish: false, revoked: true }).catch(loseControl);
    }
    // invite_speaker is intentionally NOT permission to publish.
  }
  async function connect(input: unknown) {
    validateConnection(input);
    if (bridge || control || connecting || needsReconnect) throw new AudioRuntimeError('AUDIO_BUSY');
    connecting = true;
    const ticket = ++generation;
    userId = input.userId;
    topics = [`channel_all.${input.channel}`, `channel_user.${input.channel}.${input.userId}`];
    speaker = input.initialUsers.some((user) => user.user_id === userId && user.is_speaker === true);
    try {
      bridge = await createBridge((event) => receiveEvent(event, ticket));
      if (ticket !== generation) throw new AudioRuntimeError('AUDIO_CANCELLED');
      control = createPubNub({ subscribeKey: PUBLIC_SUBSCRIBE_KEY, userId: String(userId), authKey: input.pubnubToken,
        origin: 'clubhouse.pubnubapi.com', ssl: true, restore: false, autoNetworkDetection: true,
        enableEventEngine: true, maintainPresenceState: false, suppressLeaveEvents: true,
        retryConfiguration: NO_RETRY, logVerbosity: false });
      const instance = control;
      const subscribed = new Promise<void>((resolve, reject) => {
        pendingSubscriptionReject = reject;
        pendingSubscriptionTimer = setTimeout(() => { loseControl(); }, 15000);
        instance.addListener({ message: (event) => { if (ticket === generation) controlMessage(event); }, status(status) {
          if (ticket !== generation || needsReconnect) return;
          if (status.category === 'PNConnectedCategory') { controlReady = true; resolve(); }
          else if (status.error || !['PNSubscriptionChangedCategory', 'PNAcknowledgmentCategory'].includes(status.category)) loseControl();
        } });
      });
      subscribed.catch(() => {});
      instance.subscribe({ channels: topics, withPresence: false });
      await subscribed;
      clearTimeout(pendingSubscriptionTimer); pendingSubscriptionTimer = undefined; pendingSubscriptionReject = null;
      if (ticket !== generation || needsReconnect || !controlReady) throw new AudioRuntimeError('AUDIO_CANCELLED');
      // Role remains audience until BOTH trusted initial stage and control subscription are known.
      await invoke('connect', { channel: input.channel, userId, rtcToken: input.rtcToken, initialUsers: [] });
      if (ticket !== generation || needsReconnect || !controlReady) throw new AudioRuntimeError('AUDIO_CANCELLED');
      cache = await invoke('setPermission', speaker);
      return state();
    } catch (error) { await disconnect(); throw safeAudioError(error, 'AUDIO_CONNECT_FAILED', { component: 'pubnub', phase: 'control-subscribe' }); }
    finally { connecting = false; }
  }
  function assertPublishing() {
    if (!state().connected || needsReconnect) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (!state().canPublish) throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED');
  }
  async function publishFile(input: unknown) { validateFile(input); assertPublishing(); cache = await invoke('publishFile', input); return state(); }
  async function publishAgent(input: unknown) { validateAgent(input); assertPublishing(); cache = await invoke('publishAgent', input); return state(); }
  async function publishMicrophone(input: unknown) { duration(isRecord(input) ? input.maxDurationMs : undefined); assertPublishing(); cache = await invoke('publishMicrophone', input); return state(); }
  async function stopPublishing() { if (bridge) cache = await invoke('stopPublishing'); return state(); }
  async function readFrames(input: { maxDurationMs?: number } = {}) { duration(input.maxDurationMs ?? 1000, 5000); return invoke('readFrames', input); }
  async function disconnect() {
    ++generation;
    clearTimeout(pendingSubscriptionTimer); pendingSubscriptionTimer = undefined;
    pendingSubscriptionReject?.(new AudioRuntimeError('AUDIO_CANCELLED')); pendingSubscriptionReject = null;
    closeControl();
    const media = bridge; bridge = null;
    try { await media?.call('disconnect'); } catch {}
    try { await media?.close(); } catch {}
    cache = disconnectedState(); needsReconnect = false; speaker = false;
    return state();
  }
  return { connect, state, readFrames, publishFile, publishAgent, publishMicrophone, stopPublishing, disconnect };
}
