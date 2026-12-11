import { AudioRuntimeError, safeAudioError, validateConnection, validateFile, validateAgent, validateStream, validateStreamWrite, duration, isRecord, isAudioState, isReceiveFrames, isStreamWrite } from './media-engine.js';
import type { AudioMediaState, AudioRuntime, AudioRuntimeOptions, AudioLifecycleCallback, AudioNotify, AudioEvent, AudioBridge, AudioBridgeMethod, ControlClient, ControlConfiguration, ControlListener, ReceiveFrames, StreamWrite } from './media-types.js';

export const disconnectedState = (): AudioMediaState => ({ connected: false, publishing: false, source: null, canPublish: false, remoteAudioUsers: [], permissionState: 'disconnected' });
const PUBLIC_SUBSCRIBE_KEY = 'sub-c-a4abea84-9ca3-11ea-8e71-f2b83ac9263d';
const NO_RETRY = Object.freeze({ shouldRetry: () => false, getDelay: () => 0, validate() {} });
const DISCONNECT_REASONS: Readonly<Record<string, true>> = { 'browser-closed': true, 'browser-crashed': true, 'rtc-disconnected': true, 'rtc-reconnecting': true, 'rtc-uid-banned': true, 'rtc-token-expired': true, 'rtc-shutdown-failed': true, 'receive-failed': true, 'control-disconnected': true };

export interface AudioControllerOptions extends AudioRuntimeOptions {
  createBridge(notify: AudioNotify): Promise<AudioBridge>;
  createPubNub(configuration: ControlConfiguration): ControlClient;
}
// Transport and control SDK boundaries are injectable only in this internal module.
export function createAudioController({ createBridge, createPubNub, onPermissionRevoked, onDisconnected, onRoomMember, onRoomSignal }: AudioControllerOptions): AudioRuntime {
  let bridge: AudioBridge | null = null, control: ControlClient | null = null, cache = disconnectedState(), connecting = false;
  let generation = 0, controlReady = false, needsReconnect = false, speaker = false, userId: number | undefined, topics: string[] = [];
  let pendingSubscriptionReject: ((error: AudioRuntimeError) => void) | null = null, pendingSubscriptionTimer: NodeJS.Timeout | undefined;
  let disconnecting: Promise<AudioMediaState> | null = null;
  const state = () => ({ ...cache, remoteAudioUsers: [...cache.remoteAudioUsers], canPublish: cache.canPublish && controlReady && speaker && !needsReconnect });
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
      cache = { ...cache, connected: false, canPublish: false, permissionState: 'reconnect-required' };
      closeControl();
      callback(onDisconnected, DISCONNECT_REASONS[event.reason] === true ? event.reason : 'transport-disconnected');
    }
  }
  function invoke(method: 'readFrames', input?: unknown): Promise<ReceiveFrames>;
  function invoke(method: 'writeAgentAudio', input?: unknown): Promise<StreamWrite>;
  function invoke(method: Exclude<AudioBridgeMethod, 'readFrames' | 'writeAgentAudio' | 'invalidate'>, input?: unknown): Promise<AudioMediaState>;
  async function invoke(method: AudioBridgeMethod, input?: unknown) {
    const media = bridge, ticket = generation;
    if (!media) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    try {
      const result = await media.call(method, input);
      if (ticket !== generation || media !== bridge) throw new AudioRuntimeError('AUDIO_CANCELLED');
      if (method === 'readFrames') {
        if (!isReceiveFrames(result)) throw new AudioRuntimeError('AUDIO_RECEIVE_FAILED');
        return result;
      }
      if (method === 'writeAgentAudio') {
        if (!isStreamWrite(result)) throw new AudioRuntimeError('AUDIO_PUBLISH_FAILED');
        return result;
      }
      if (!isAudioState(result)) throw new AudioRuntimeError('AUDIO_CONNECT_FAILED');
      cache = result;
      return result;
    }
    catch (error) {
      if (ticket !== generation || media !== bridge) throw new AudioRuntimeError('AUDIO_CANCELLED');
      throw safeAudioError(error, method.startsWith('publish') || method === 'writeAgentAudio' ? 'AUDIO_PUBLISH_FAILED' : 'AUDIO_CONNECT_FAILED', { component: 'browser-bridge', phase: method });
    }
  }
  function loseControl() {
    if (needsReconnect) return;
    needsReconnect = true;
    cache = { ...cache, connected: false, canPublish: false, permissionState: 'reconnect-required' };
    const media = bridge;
    closeControl();
    pendingSubscriptionReject?.(new AudioRuntimeError('AUDIO_CONNECT_FAILED', { component: 'pubnub', phase: 'control-subscribe', reason: 'control-subscription-failed' }));
    if (media) void media.call('invalidate', 'control-disconnected').catch(() => {});
    callback(onDisconnected, 'control-disconnected');
  }
  function updatePermission(input: unknown) {
    const media = bridge, ticket = generation;
    if (!media) return;
    void invoke('setPermission', input).catch(() => {
      if (ticket === generation && media === bridge) loseControl();
    });
  }
  function controlMessage(event: Parameters<ControlListener['message']>[0]) {
    if (!controlReady || needsReconnect || !topics.includes(event.channel)) return;
    const message = event.message;
    if (!isRecord(message)) return;
    if (message.action === 'end_channel') { loseControl(); return; }
    const targeted = event.channel === topics[1];
    const profile = isRecord(message.user_profile) ? message.user_profile : undefined;
    const id = message.action === 'join_channel' || message.action === 'add_speaker' ? profile?.user_id : message.user_id;
    // The room's membership is live: everyone's comings, goings and role
    // changes arrive here, not only this account's. Display only — nothing
    // below treats them as permission.
    if (!targeted && typeof message.action === 'string' && typeof id === 'number' && Number.isSafeInteger(id) && id > 0
      && ['join_channel', 'leave_channel', 'add_speaker', 'remove_speaker', 'uninvite_speaker', 'make_moderator', 'remove_from_channel'].includes(message.action)) {
      try { onRoomMember?.({ action: message.action, userId: id, profile }); } catch {}
    } else if (!targeted && onRoomSignal && typeof message.action === 'string' && /^[a-z0-9_.]{1,64}$/.test(message.action)) {
      // Everything else the room says about itself: reactions, chat, and
      // actions this client has never heard of. Passed on as plain values so
      // a new kind of event is visible the first time it happens.
      const actor = isRecord(message.action_user_profile) ? message.action_user_profile : undefined;
      const from = [message.user_id, message.from_user_id, actor?.id, actor?.user_id, profile?.user_id].find((value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
      const fields: Record<string, string | number | boolean> = {};
      const secret = /token|secret|password|phone|email|auth/i;
      const keep = (key: string, value: unknown) => {
        if (Object.keys(fields).length >= 40 || secret.test(key)) return;
        if (typeof value === 'string') fields[key] = value.slice(0, 500);
        else if (typeof value === 'number' || typeof value === 'boolean') fields[key] = value;
      };
      for (const [key, value] of Object.entries(message)) {
        if (key === 'action') continue;
        // One level down, as "outer.inner": a reaction to a person names who
        // reacted and who was reacted to in profiles of their own.
        if (isRecord(value)) { for (const [inner, held] of Object.entries(value)) if (!secret.test(key)) keep(`${key}.${inner}`, held); }
        else keep(key, value);
      }
      if (profile && typeof profile.name === 'string') fields.name = profile.name.slice(0, 200);
      try { onRoomSignal({ action: message.action, userId: typeof from === 'number' ? from : 0, fields }); } catch {}
    }
    if (id !== userId && !(message.action === 'uninvite_speaker' && targeted)) return;
    if (message.action === 'leave_channel') { loseControl(); return; }
    if (message.action === 'add_speaker' || message.action === 'join_channel') {
      if (message.action === 'join_channel' && profile?.is_speaker !== true) return;
      speaker = true;
      if (bridge && cache.connected) updatePermission(true);
    } else if (message.action === 'remove_speaker' || message.action === 'uninvite_speaker') {
      speaker = false;
      cache = { ...cache, canPublish: false, permissionState: 'audience' };
      updatePermission({ canPublish: false, revoked: true });
    }
    // invite_speaker is intentionally NOT permission to publish.
  }
  async function connect(input: unknown) {
    validateConnection(input);
    if (bridge || control || connecting || disconnecting || needsReconnect) throw new AudioRuntimeError('AUDIO_BUSY');
    connecting = true;
    const ticket = ++generation;
    userId = input.userId;
    topics = [`channel_all.${input.channel}`, `channel_user.${input.channel}.${input.userId}`];
    // The HTTP snapshot predates subscription and cannot prove current stage permission,
    // so by default only a stage event seen after subscribing does. An account that was
    // already on stage when it joined never gets that event; the operator can opt in to
    // taking the join response's word for it with CLUBHOUSE_AUDIO_STAGE_FROM_JOIN=on.
    // A later remove_speaker or uninvite_speaker still revokes it.
    speaker = process.env.CLUBHOUSE_AUDIO_STAGE_FROM_JOIN === 'on'
      && input.initialUsers.some((user) => user.user_id === input.userId && user.is_speaker === true);
    try {
      const created = await createBridge((event) => receiveEvent(event, ticket));
      if (ticket !== generation) {
        // A prior disconnect may have captured no bridge while startup was pending.
        try { await disconnecting; } catch {}
        bridge = created;
        await disconnect();
        throw new AudioRuntimeError('AUDIO_CANCELLED');
      }
      bridge = created;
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
      // Only authoritative self stage events observed after subscription enable publication.
      await invoke('connect', { channel: input.channel, userId, rtcToken: input.rtcToken, initialUsers: [] });
      if (ticket !== generation || needsReconnect || !controlReady) throw new AudioRuntimeError('AUDIO_CANCELLED');
      await invoke('setPermission', speaker);
      return state();
    } catch (error) {
      if (ticket === generation) await disconnect();
      throw safeAudioError(error, 'AUDIO_CONNECT_FAILED', { component: 'pubnub', phase: 'control-subscribe' });
    }
    finally { connecting = false; }
  }
  function assertPublishing() {
    if (!cache.connected || needsReconnect) throw new AudioRuntimeError('AUDIO_NOT_CONNECTED');
    if (!cache.canPublish || !controlReady || !speaker) throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED');
  }
  async function publishFile(input: unknown) { validateFile(input); assertPublishing(); await invoke('publishFile', input); return state(); }
  async function publishAgent(input: unknown) { validateAgent(input); assertPublishing(); await invoke('publishAgent', input); return state(); }
  async function publishMicrophone(input: unknown) { duration(isRecord(input) ? input.maxDurationMs : undefined); assertPublishing(); await invoke('publishMicrophone', input); return state(); }
  async function publishAgentStream(input: unknown) { validateStream(input); assertPublishing(); await invoke('publishAgentStream', input); return state(); }
  async function writeAgentAudio(input: unknown) {
    validateStreamWrite(input); assertPublishing();
    return invoke('writeAgentAudio', { data: Buffer.from(input.pcm.buffer, input.pcm.byteOffset, input.pcm.byteLength).toString('base64') });
  }
  async function stopPublishing() { if (bridge) await invoke('stopPublishing'); return state(); }
  async function readFrames(input: { maxDurationMs?: number; ignore?: number[]; voices?: boolean } = {}) { duration(input.maxDurationMs ?? 1000, 5000); return invoke('readFrames', input); }
  async function disconnect() {
    if (disconnecting) return disconnecting;
    ++generation;
    clearTimeout(pendingSubscriptionTimer); pendingSubscriptionTimer = undefined;
    pendingSubscriptionReject?.(new AudioRuntimeError('AUDIO_CANCELLED')); pendingSubscriptionReject = null;
    closeControl();
    const media = bridge;
    disconnecting = (async () => {
      try { await media?.call('disconnect'); } catch {}
      let closed = !media;
      try { await media?.close(); closed = true; } catch {}
      if (!closed) {
        // Even a stopped engine leaves browser/server cleanup owned until termination succeeds.
        needsReconnect = true; speaker = false;
        cache = { ...cache, connected: true, canPublish: false, permissionState: 'reconnect-required' };
        throw new AudioRuntimeError('AUDIO_DISCONNECT_FAILED');
      }
      bridge = null;
      cache = disconnectedState(); needsReconnect = false; speaker = false;
      return state();
    })();
    try { return await disconnecting; } finally { disconnecting = null; }
  }
  return { connect, state, readFrames, publishFile, publishAgent, publishMicrophone, publishAgentStream, writeAgentAudio, stopPublishing, disconnect };
}
