import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMediaEngine, createBrowserReceive, AudioRuntimeError, validateConnection, callMediaEngine } from '../src/audio/media-engine.js';
import { createAudioController, disconnectedState } from '../src/audio/controller.js';
import { createBrowserBridge } from '../src/audio/browser-bridge.js';
import type { Browser } from 'playwright';
import { PcmRing, PcmResampler, PcmPlayout } from '../src/audio/pcm.js';
import type { AudioEvent, AudioNotify, ControlListener, AudioBridgeMethod, AudioBridge, AudioMediaState } from '../src/audio/media-types.js';
import type { LocalAudioTrack, RtcClient, RemoteAudioUser, MediaSdk, BrowserStreamOptions } from '../src/audio/browser-types.js';
import type { AudioTimer } from '../src/audio/media-engine.js';

// Intentional loading boundary: install browser doubles only after private-browser import admission.
const { chromium } = await import('playwright');

const connection = { channel: 'isolated-fixture', userId: 42, rtcToken: 'fixture-rtc-secret', pubnubToken: 'fixture-control-secret', initialUsers: [{ user_id: 42, is_speaker: true }] };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
class FixtureRtc extends EventEmitter implements RtcClient {
  remoteUsers: RemoteAudioUser[] = [];
  role: 'audience' | 'host' | undefined;
  left = false;
  async setClientRole(role: 'audience' | 'host') { this.role = role; }
  async join() {}
  async leave() { this.left = true; }
  async subscribe() {}
  async publish() {}
  async unpublish() {}
}
class FixtureTrack extends EventEmitter implements LocalAudioTrack {
  deviceClosed = false;
  closed = false;
  bufferStarted = false;
  media = { stop: () => { this.deviceClosed = true; }, addEventListener() {} };
  getMediaStreamTrack() { return this.media; }
  close() { this.closed = true; }
  stop() {}
  stopProcessAudioBuffer() {}
  startProcessAudioBuffer() { this.bufferStarted = true; }
}
function fixture({ decodeAudio = async () => ({ duration: 0.01 }) }: { decodeAudio?: (bytes: Uint8Array, mimeType: string) => Promise<{ duration: number }> } = {}) {
  const events: AudioEvent[] = [], timers = new Map<AudioTimer, () => void>(), tracks: FixtureTrack[] = [];
  let micCalls = 0, receiveClosed = false;
  let receivePcm!: (pcm: Int16Array) => void;
  const rtc = new FixtureRtc();
  function track() { const value = new FixtureTrack(); tracks.push(value); return value; }
  const sdk: MediaSdk<{ duration: number }> = { setLogLevel() {}, disableLogUpload() {}, createClient: () => rtc,
    createMicrophoneAudioTrack: async () => { micCalls++; return track(); }, createBufferSourceAudioTrack: async () => track(), createCustomAudioTrack: () => track() };
  const engine = createMediaEngine({ sdk,
    createReceive: async (callback) => { receivePcm = callback; return { attach: () => ({ disconnect() {} }), setActive() {}, close: async () => { receiveClosed = true; } }; },
    decodeAudio, notify: (event) => events.push(event),
    schedule: (callback) => { const id = Symbol(); timers.set(id, callback); return id; }, cancelTimer: (id) => timers.delete(id) });
  return { engine, sdk, rtc, tracks, track, timers, events, pcm: (value: Int16Array) => receivePcm(value), get micCalls() { return micCalls; }, get receiveClosed() { return receiveClosed; } };
}
const code = (expected: string) => (error: unknown): error is AudioRuntimeError => error instanceof AudioRuntimeError && error.code === expected && !String(error).includes('secret');

test('stage state blocks microphone access, and connect never requests microphone', async () => {
  const f = fixture();
  await f.engine.connect({ ...connection, initialUsers: [{ user_id: 42, is_speaker: false }] });
  assert.equal(f.micCalls, 0);
  await assert.rejects(f.engine.publishMicrophone({ maxDurationMs: 100 }), code('AUDIO_PERMISSION_REQUIRED'));
  assert.equal(f.micCalls, 0);
  await f.engine.disconnect();
});

test('finite source deadline closes device and demotes audience without changing stage authorization', async () => {
  const f = fixture(); await f.engine.connect(connection);
  await f.engine.publishMicrophone({ maxDurationMs: 100 });
  assert.equal(f.engine.state().publishing, true);
  [...f.timers.values()][0](); await flush();
  assert.equal(f.tracks[0].deviceClosed, true);
  assert.equal(f.tracks[0].closed, true);
  assert.equal(f.engine.state().publishing, false);
  assert.equal(f.engine.state().canPublish, true);
  assert.equal(f.rtc.role, 'audience');
  await f.engine.disconnect();
});

test('cancelling pending microphone creation closes the eventual device and never publishes', async () => {
  const f = fixture(), pending = deferred<FixtureTrack>(); let published = false;
  f.sdk.createMicrophoneAudioTrack = () => pending.promise;
  f.rtc.publish = async () => { published = true; };
  await f.engine.connect(connection);
  const start = f.engine.publishMicrophone({ maxDurationMs: 100 });
  const rejection = assert.rejects(start, code('AUDIO_CANCELLED'));
  await f.engine.stopPublishing();
  const late = f.track(); pending.resolve(late); await rejection;
  assert.equal(late.deviceClosed, true); assert.equal(late.closed, true);
  assert.equal(published, false); assert.equal(f.engine.state().publishing, false);
  await f.engine.disconnect();
});

test('revocation during host escalation closes microphone before pending SDK work resolves', async () => {
  const f = fixture(), pending = deferred(); let publishCalls = 0;
  await f.engine.connect(connection);
  f.rtc.setClientRole = (role) => role === 'host' ? pending.promise : Promise.resolve();
  f.rtc.publish = async () => { publishCalls++; };
  const start = f.engine.publishMicrophone({ maxDurationMs: 100 });
  const rejection = assert.rejects(start, code('AUDIO_CANCELLED'));
  await flush();
  await f.engine.setPermission(false, { revoked: true });
  assert.equal(f.tracks[0].deviceClosed, true);
  assert.equal(f.engine.state().canPublish, false);
  pending.resolve(); await rejection;
  assert.equal(publishCalls, 0);
  assert.equal(f.events.some((event) => event.type === 'permission-revoked'), true);
  await f.engine.disconnect();
});

test('SDK publishing failure closes all source resources and excludes exception secrets', async () => {
  const f = fixture(); await f.engine.connect(connection);
  f.rtc.publish = async () => { throw new Error('fixture-rtc-secret fixture-control-secret'); };
  await assert.rejects(f.engine.publishMicrophone({ maxDurationMs: 100 }), code('AUDIO_PUBLISH_FAILED'));
  assert.equal(f.tracks[0].deviceClosed, true); assert.equal(f.tracks[0].closed, true);
  assert.equal(f.timers.size, 0); assert.equal(f.engine.state().publishing, false);
  assert.equal(JSON.stringify(f.events).includes('secret'), false);
  await f.engine.disconnect(); assert.equal(f.receiveClosed, true);
});

for (const [source, method] of [['File', 'publishFile'], ['Agent', 'publishAgent']] as const) {
  test(`${source.toLowerCase()} starts only after full decoded duration validation, and natural end closes its track`, async () => {
    const f = fixture(); await f.engine.connect(connection);
    await assert.rejects(f.engine[method]({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 1 }), code('INVALID_AUDIO_INPUT'));
    assert.equal(f.tracks.length, 0);
    await f.engine[method]({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 });
    const track = f.tracks[0]; assert.equal(track.bufferStarted, true);
    assert.equal(f.engine.state().source, source.toLowerCase());
    assert.equal(f.micCalls, 0);
    track.emit('source-state-change', 'stopped'); await flush();
    assert.equal(track.closed, true); assert.equal(f.engine.state().publishing, false);
    assert.equal(f.timers.size, 0);
    await f.engine.disconnect();
  });
}

test('publication duration and source bounds reject before any microphone capture', async () => {
  const f = fixture(); await f.engine.connect(connection);
  for (const maxDurationMs of [0, -1, 30001, Infinity, 1.5, undefined]) await assert.rejects(f.engine.publishMicrophone({ maxDurationMs }), code('INVALID_AUDIO_INPUT'));
  for (const bytes of ['https://example.com/audio', 'C:/private.wav', new Uint8Array(), new Uint8Array(10 * 1024 * 1024 + 1)]) await assert.rejects(f.engine.publishFile({ bytes, mimeType: 'audio/wav', maxDurationMs: 100 }), code('INVALID_AUDIO_INPUT'));
  assert.equal(f.micCalls, 0); await f.engine.disconnect();
});

test('agent media rejects unsafe sources, unsupported MIME types and nonfinite durations before decoding', async () => {
  let decoded = 0;
  const f = fixture({ decodeAudio: async () => { decoded++; return { duration: 0.01 }; } });
  await f.engine.connect(connection);
  const input = { bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 };
  for (const maxDurationMs of [0, -1, 30001, Infinity, NaN, 1.5, undefined]) await assert.rejects(f.engine.publishAgent({ ...input, maxDurationMs }), code('INVALID_AUDIO_INPUT'));
  for (const bytes of ['https://example.com/audio', 'C:/private.wav', new Uint8Array(), new Uint8Array(8 * 1024 * 1024 + 1)]) await assert.rejects(f.engine.publishAgent({ ...input, bytes }), code('INVALID_AUDIO_INPUT'));
  for (const mimeType of ['audio/x-wav', 'audio/flac', 'audio/aac', 'application/octet-stream', undefined]) await assert.rejects(f.engine.publishAgent({ ...input, mimeType }), code('INVALID_AUDIO_INPUT'));
  assert.equal(decoded, 0); assert.equal(f.micCalls, 0); assert.equal(f.tracks.length, 0);
  await f.engine.disconnect();
});

test('agent decoded duration must be positive, finite and within the explicit deadline', async () => {
  let decodedDuration = 0;
  const f = fixture({ decodeAudio: async () => ({ duration: decodedDuration }) });
  await f.engine.connect(connection);
  const input = { bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 30000 };
  for (decodedDuration of [0, -1, NaN, Infinity, 30.001]) await assert.rejects(f.engine.publishAgent(input), (error: unknown) => {
    assert.ok(code('INVALID_AUDIO_INPUT')(error));
    assert.equal(error.diagnostics.component, 'agent');
    assert.equal(error.diagnostics.reason, 'agent-duration-exceeds-limit');
    return true;
  });
  assert.equal(f.tracks.length, 0); assert.equal(f.rtc.role, 'audience');
  decodedDuration = 30;
  await f.engine.publishAgent(input);
  assert.equal(f.engine.state().source, 'agent');
  [...f.timers.values()][0](); await flush();
  assert.equal(f.tracks[0].closed, true); assert.equal(f.tracks[0].deviceClosed, true);
  assert.equal(f.engine.state().publishing, false); assert.equal(f.micCalls, 0);
  await f.engine.disconnect();
});

for (const cancellation of ['stop', 'stage-revocation', 'disconnect']) {
  test(`${cancellation} cancels pending agent track creation and releases a late track without publishing`, async () => {
    const f = fixture(), pending = deferred<FixtureTrack>(); let publishCalls = 0;
    f.sdk.createBufferSourceAudioTrack = () => pending.promise;
    f.rtc.publish = async () => { publishCalls++; };
    await f.engine.connect(connection);
    const start = f.engine.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 });
    const rejection = assert.rejects(start, code('AUDIO_CANCELLED'));
    await flush();
    if (cancellation === 'stop') await f.engine.stopPublishing();
    else if (cancellation === 'stage-revocation') await f.engine.setPermission(false, { revoked: true });
    else await f.engine.disconnect();
    const late = f.track(); pending.resolve(late); await rejection;
    assert.equal(late.deviceClosed, true); assert.equal(late.closed, true);
    assert.equal(publishCalls, 0); assert.equal(f.engine.state().publishing, false);
    assert.equal(f.timers.size, 0); assert.equal(f.micCalls, 0);
    if (cancellation !== 'stop') assert.equal(f.engine.state().canPublish, false);
    await f.engine.disconnect();
  });
}

test('agent decode failure is distinct from microphone access and hides decoder exceptions', async () => {
  const f = fixture({ decodeAudio: async () => { throw Object.assign(new Error('fixture-rtc-secret'), { name: 'EncodingError' }); } });
  await f.engine.connect(connection);
  await assert.rejects(f.engine.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 }), (error: unknown) => {
    assert.ok(code('AUDIO_PUBLISH_FAILED')(error));
    assert.equal(error.diagnostics.component, 'agent');
    assert.equal(error.diagnostics.reason, 'agent-decode-failed');
    assert.equal(JSON.stringify(error).includes('fixture-rtc-secret'), false);
    return true;
  });
  assert.equal(f.micCalls, 0); assert.equal(f.tracks.length, 0);
  assert.equal(f.engine.state().publishing, false);
  await f.engine.disconnect();
});

for (const event of ['token-privilege-will-expire', 'token-privilege-did-expire', 'connection-state-change']) {
  test(`RTC ${event} fails closed immediately without automatic rejoin`, async () => {
    const f = fixture(); let joins = 0; f.rtc.join = async () => { joins++; };
    await f.engine.connect(connection); await f.engine.publishMicrophone({ maxDurationMs: 100 });
    f.rtc.emit(event, 'RECONNECTING', 'CONNECTED', 'UID_BANNED');
    assert.equal(f.tracks[0].deviceClosed, true);
    assert.equal(f.engine.state().canPublish, false);
    await assert.rejects(f.engine.publishMicrophone({ maxDurationMs: 100 }), code('AUDIO_NOT_CONNECTED'));
    await flush(); assert.equal(joins, 1); assert.equal(f.rtc.left, true);
    await f.engine.disconnect();
  });
}

test('failed unpublish still closes microphone immediately and requires explicit reconnect', async () => {
  const f = fixture(); await f.engine.connect(connection);
  await f.engine.publishMicrophone({ maxDurationMs: 100 });
  f.rtc.unpublish = async () => { throw new Error('fixture-rtc-secret'); };
  const stopped = f.engine.stopPublishing();
  assert.equal(f.tracks[0].deviceClosed, true);
  await assert.rejects(stopped, code('AUDIO_STOP_FAILED'));
  assert.equal(f.engine.state().canPublish, false);
  assert.equal(f.events.some((event) => event.type === 'disconnected'), true);
  await f.engine.disconnect();
});

test('remote unpublish while subscription is pending cannot reattach stale receive audio', async () => {
  const f = fixture(), subscribed = deferred(); await f.engine.connect(connection);
  f.rtc.subscribe = () => subscribed.promise;
  const remote = { uid: 7, hasAudio: true, audioTrack: { getMediaStreamTrack: () => ({}) } };
  f.rtc.emit('user-published', remote, 'audio');
  f.rtc.emit('user-unpublished', remote, 'audio');
  subscribed.resolve(); await flush();
  assert.deepEqual(f.engine.state().remoteAudioUsers, []);
  assert.equal(f.engine.readFrames().available, false);
  await f.engine.disconnect();
});

for (const cancellation of ['user-unpublished', 'user-left', 'superseded'] as const) {
  test(`a rejected ${cancellation} subscription cannot disconnect the healthy room`, async () => {
    const f = fixture(), subscribed = deferred(); await f.engine.connect(connection);
    f.rtc.subscribe = () => subscribed.promise;
    const remote = { uid: 7, hasAudio: true, audioTrack: { getMediaStreamTrack: () => ({}) } };
    f.rtc.emit('user-published', remote, 'audio');
    if (cancellation === 'superseded') {
      f.rtc.subscribe = async () => {};
      f.rtc.emit('user-published', remote, 'audio');
      await flush();
    } else f.rtc.emit(cancellation, remote, 'audio');
    subscribed.reject(new Error('obsolete subscription'));
    await flush();
    assert.equal(f.engine.state().connected, true);
    assert.deepEqual(f.engine.state().remoteAudioUsers, cancellation === 'superseded' ? [7] : []);
    assert.equal(f.events.some((event) => event.type === 'disconnected'), false);
    await f.engine.disconnect();
  });
}

for (const failure of ['subscribe', 'attach'] as const) {
  test(`a current remote ${failure} failure disconnects and closes the active source`, async () => {
    const f = fixture(); await f.engine.connect(connection);
    await f.engine.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 });
    if (failure === 'subscribe') f.rtc.subscribe = async () => { throw new Error('current subscription failed'); };
    f.rtc.emit('user-published', { uid: 7, hasAudio: true }, 'audio');
    await flush();
    assert.equal(f.engine.state().connected, false);
    assert.equal(f.tracks[0].closed, true);
    assert.equal(f.events.some((event) => event.type === 'disconnected' && event.reason === 'receive-failed'), true);
    await f.engine.disconnect();
  });
}

test('only confirmed remote subscriptions appear as numeric audio identities until unpublish', async () => {
  const f = fixture(), subscribed = deferred(); await f.engine.connect(connection);
  f.rtc.subscribe = () => subscribed.promise;
  const remote = { uid: 7, hasAudio: true, audioTrack: { getMediaStreamTrack: () => ({}) } };
  f.rtc.emit('user-published', remote, 'audio');
  assert.deepEqual(f.engine.state().remoteAudioUsers, []);
  subscribed.resolve(); await flush();
  assert.deepEqual(f.engine.state().remoteAudioUsers, [7]);
  f.rtc.emit('user-unpublished', remote, 'audio');
  assert.deepEqual(f.engine.state().remoteAudioUsers, []);
  await f.engine.disconnect();
});

test('receive reports absence honestly and returns bounded little-endian PCM samples', async () => {
  const f = fixture(); await f.engine.connect(connection);
  assert.equal(f.engine.readFrames().available, false);
  f.pcm(Int16Array.of(-32768, -1, 0, 32767));
  const frames = f.engine.readFrames({ maxDurationMs: 1 });
  assert.equal(frames.available, true); assert.equal(frames.durationMs, 0.25);
  assert.deepEqual([...Buffer.from(frames.data, 'base64')], [0, 128, 255, 255, 0, 0, 255, 127]);
  assert.equal(f.engine.readFrames().available, false);
  assert.throws(() => f.engine.readFrames({ maxDurationMs: 5001 }), code('INVALID_AUDIO_INPUT'));
  await f.engine.disconnect();
});

test('receive ring expires oldest samples at exactly five seconds', () => {
  const ring = new PcmRing(); ring.push(new Int16Array(80000).fill(1)); ring.push(Int16Array.of(2, 3));
  const received = ring.read(90000); assert.equal(received.length, 80000);
  assert.equal(received[0], 1); assert.deepEqual([...received.slice(-2)], [2, 3]); assert.equal(ring.read(1).length, 0);
});

test('receive surfaces overwritten audio once and ring reset clears loss accounting', async () => {
  const f = fixture(); await f.engine.connect(connection);
  f.pcm(new Int16Array(80000)); f.pcm(Int16Array.of(2, 3));
  assert.equal(f.engine.readFrames({ maxDurationMs: 5000 }).droppedDurationMs, 0.125);
  assert.equal(f.engine.readFrames().droppedDurationMs, 0);
  await f.engine.disconnect();
  const ring = new PcmRing(); ring.push(new Int16Array(80002)); ring.clear();
  assert.equal(ring.takeDroppedSamples(), 0);
  assert.equal(ring.read(1).length, 0);
});

test('streaming mono resampling preserves fractional phase across render blocks', () => {
  const left = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(i / 17) * 0.5);
  const right = Float32Array.from(left, (value) => -value * 0.25);
  const whole = new PcmResampler(44100).process([left, right]);
  const split = new PcmResampler(44100), result: number[] = [];
  for (let i = 0; i < left.length; i += 128) result.push(...split.process([left.slice(i, i + 128), right.slice(i, i + 128)]));
  assert.deepEqual(Int16Array.from(result), whole); assert.equal(whole.length, 1600);
  assert.equal(new PcmResampler(48000).process([Float32Array.of(1, 1, 1)])[0], 32767);
});

function controllerFixture({ confirmed = true, base = fixture() }: { confirmed?: boolean; base?: ReturnType<typeof fixture> } = {}) {
  const f = base; let listener!: ControlListener, closed = false, notify!: AudioNotify;
  const control = { addListener(value: ControlListener) { listener = value; }, subscribe() { if (confirmed) queueMicrotask(() => listener.status({ category: 'PNConnectedCategory' })); }, removeAllListeners() {}, unsubscribeAll() {}, destroy() { closed = true; } };
  const callbacks: { reason: string }[] = [];
  const runtime = createAudioController({ createBridge: async (callback) => {
    notify = callback;
    return { async call(method: AudioBridgeMethod, input?: unknown) {
      const value = await callMediaEngine(f.engine, method, input);
      if (['connect', 'setPermission', 'publishMicrophone', 'publishFile', 'publishAgent', 'publishAgentStream', 'stopPublishing'].includes(method)) callback({ type: 'state', state: f.engine.state() });
      return value;
    }, close: async () => {} };
  }, createPubNub: () => control, onDisconnected: (value) => callbacks.push(value) });
  return { ...f, runtime, callbacks, get listener() { return listener; }, get closed() { return closed; }, notify: (event: AudioEvent) => notify(event) };
}

test('the initial speaker snapshot cannot publish without a postsubscription stage event', async () => {
  const f = controllerFixture({ confirmed: false }); const connecting = f.runtime.connect(connection);
  await flush(); assert.equal(f.runtime.state().canPublish, false);
  await assert.rejects(f.runtime.publishMicrophone({ maxDurationMs: 100 }), code('AUDIO_NOT_CONNECTED'));
  await assert.rejects(f.runtime.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 }), code('AUDIO_NOT_CONNECTED'));
  f.listener.status({ category: 'PNConnectedCategory' }); await connecting;
  assert.equal(f.runtime.state().canPublish, false);
  await assert.rejects(f.runtime.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 }), code('AUDIO_PERMISSION_REQUIRED'));
  f.listener.message({ channel: 'channel_all.isolated-fixture', message: { action: 'add_speaker', user_profile: { user_id: 42 } } });
  await flush();
  assert.equal(f.runtime.state().canPublish, true);
  await f.runtime.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 });
  assert.equal(f.runtime.state().source, 'agent'); assert.equal(f.micCalls, 0);
  await f.runtime.disconnect();
});

test('invite alone is not publishing permission; user-targeted uninvite and control loss fail closed', async () => {
  const f = controllerFixture(); await f.runtime.connect({ ...connection, initialUsers: [{ user_id: 42, is_speaker: false }] });
  f.listener.message({ channel: 'channel_user.isolated-fixture.42', message: { action: 'invite_speaker', user_id: 42 } });
  assert.equal(f.runtime.state().canPublish, false);
  f.listener.message({ channel: 'channel_all.isolated-fixture', message: { action: 'add_speaker', user_profile: { user_id: 42 } } }); await flush();
  assert.equal(f.runtime.state().canPublish, true);
  await f.runtime.publishMicrophone({ maxDurationMs: 100 });
  f.listener.message({ channel: 'channel_user.isolated-fixture.42', message: { action: 'uninvite_speaker' } });
  assert.equal(f.runtime.state().canPublish, false); await flush(); assert.equal(f.tracks[0].closed, true);
  f.listener.status({ category: 'PNNetworkDownCategory' }); await flush();
  assert.equal(f.runtime.state().connected, false); assert.equal(f.closed, true);
  assert.equal(f.callbacks[0].reason, 'control-disconnected');
  await assert.rejects(f.runtime.connect(connection), code('AUDIO_BUSY'));
  await f.runtime.disconnect();
});

test('agent publication requires current stage permission and healthy control, which closes an active source on loss', async () => {
  const f = controllerFixture();
  const input = { bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 };
  await f.runtime.connect({ ...connection, initialUsers: [{ user_id: 42, is_speaker: false }] });
  await assert.rejects(f.runtime.publishAgent(input), code('AUDIO_PERMISSION_REQUIRED'));
  assert.equal(f.tracks.length, 0); assert.equal(f.micCalls, 0);
  f.listener.message({ channel: 'channel_all.isolated-fixture', message: { action: 'add_speaker', user_profile: { user_id: 42 } } }); await flush();
  await f.runtime.publishAgent(input);
  assert.equal(f.runtime.state().source, 'agent');
  f.listener.message({ channel: 'channel_user.isolated-fixture.42', message: { action: 'uninvite_speaker' } });
  assert.equal(f.tracks[0].closed, true); await flush();
  assert.equal(f.runtime.state().source, null);
  await assert.rejects(f.runtime.publishAgent(input), code('AUDIO_PERMISSION_REQUIRED'));
  f.listener.message({ channel: 'channel_all.isolated-fixture', message: { action: 'add_speaker', user_profile: { user_id: 42 } } }); await flush();
  await f.runtime.publishAgent(input);
  f.listener.status({ category: 'PNNetworkDownCategory' });
  assert.equal(f.tracks[1].closed, true);
  assert.equal(f.runtime.state().canPublish, false);
  await assert.rejects(f.runtime.publishAgent(input), code('AUDIO_NOT_CONNECTED'));
  assert.equal(f.micCalls, 0);
  await f.runtime.disconnect();
  assert.equal(f.runtime.state().source, null);
  assert.equal(f.runtime.state().publishing, false);
});

test('failed control subscription releases bridge and never exposes publishing permission', async () => {
  const f = controllerFixture({ confirmed: false });
  const connecting = f.runtime.connect(connection);
  const rejection = assert.rejects(connecting, code('AUDIO_CONNECT_FAILED'));
  await flush();
  f.listener.status({ category: 'PNAccessDeniedCategory', error: true });
  await rejection;
  assert.equal(f.closed, true);
  assert.equal(f.runtime.state().canPublish, false);
  assert.equal(f.runtime.state().connected, false);
  await f.runtime.disconnect();
});

test('unsafe user IDs and untrusted connection inputs are fixed sanitized errors', () => {
  for (const userId of ['42', Number.MAX_SAFE_INTEGER + 1, 0, 4294967296]) assert.throws(() => validateConnection({ ...connection, userId }), code('INVALID_AUDIO_INPUT'));
  assert.throws(() => validateConnection({ ...connection, channel: 'https://example.com/secret' }), code('INVALID_AUDIO_INPUT'));
});

test('physical microphone denial is distinguished from stage authorization without leaking SDK exception data', async () => {
  const f = fixture();
  await f.engine.connect(connection);
  f.sdk.createMicrophoneAudioTrack = async () => {
    throw Object.assign(new Error('fixture-rtc-secret at https://private.invalid/?token=fixture-control-secret'), {
      name: 'NotAllowedError', code: 'fixture-control-secret', diagnostics: { token: 'fixture-rtc-secret' },
    });
  };
  await assert.rejects(f.engine.publishMicrophone({ maxDurationMs: 1000 }), (error: unknown) => {
    assert.ok(error instanceof AudioRuntimeError);
    assert.equal(error.code, 'AUDIO_PUBLISH_FAILED');
    assert.equal(error.diagnostics.component, 'microphone');
    assert.equal(error.diagnostics.phase, 'open-microphone');
    assert.equal(error.diagnostics.reason, 'microphone-permission-denied');
    assert.equal(JSON.stringify(error).includes('fixture-rtc-secret'), false);
    assert.equal(JSON.stringify(error).includes('fixture-control-secret'), false);
    assert.equal(Object.hasOwn(error.diagnostics, 'sdkCode'), false);
    return true;
  });
  assert.equal(f.rtc.role, 'audience');
  assert.equal(f.engine.state().publishing, false);
  assert.equal(f.tracks.length, 0);
  await f.engine.disconnect();
});

test('a duplicate RTC identity reports its safe cause and cleans up the rejected connection', async () => {
  const f = fixture();
  f.rtc.join = async () => { throw Object.assign(new Error('fixture-rtc-secret'), { code: 'UID_CONFLICT' }); };
  await assert.rejects(f.engine.connect(connection), (error: unknown) => {
    assert.ok(error instanceof AudioRuntimeError);
    assert.equal(error.code, 'AUDIO_CONNECT_FAILED');
    assert.equal(error.diagnostics.phase, 'rtc-join');
    assert.equal(error.diagnostics.reason, 'rtc-uid-conflict');
    assert.equal(error.diagnostics.sdkCode, 'UID_CONFLICT');
    assert.equal(JSON.stringify(error).includes('fixture-rtc-secret'), false);
    return true;
  });
  assert.equal(f.engine.state().connected, false);
  assert.equal(f.rtc.left, true);
  assert.equal(f.receiveClosed, true);
});

function browserAudioFixture(t: TestContext, sampleRate = 48000) {
  const context = {
    sampleRate, state: 'running', destination: {}, audioWorklet: { async addModule() {} },
    createGain: () => ({ gain: { value: 1 }, connect() { return this; }, disconnect() {} }),
    async resume() {}, async close() { this.state = 'closed'; },
  };
  const processor = {
    onprocessorerror: null as ((event: Event) => void) | null,
    port: { onmessage: null as ((event: MessageEvent<unknown>) => void) | null, postMessage() {} },
    connect: () => ({ connect() {} }), disconnect() {},
  };
  for (const [name, constructor] of [['AudioContext', function () { return context; }], ['AudioWorkletNode', function () { return processor; }]] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: constructor });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); });
  }
  return { context, processor };
}

test('an unsupported browser receive rate rejects connection and closes its audio context', async (t) => {
  const { context } = browserAudioFixture(t, 8000);
  const f = fixture();
  const engine = createMediaEngine({
    sdk: f.sdk, decodeAudio: async () => ({ duration: 0.01 }),
    createReceive: (onPcm, onFailure) => createBrowserReceive(onPcm, new URL('http://127.0.0.1/fixture.js'), onFailure),
  });
  await assert.rejects(engine.connect(connection), code('AUDIO_RECEIVE_FAILED'));
  assert.equal(engine.state().connected, false);
  assert.equal(context.state, 'closed');
  await engine.disconnect();
});

test('a browser worklet fault fails closed instead of reporting indefinite absent audio', async (t) => {
  const { context, processor } = browserAudioFixture(t);
  const f = fixture(), events: AudioEvent[] = [];
  const engine = createMediaEngine({
    sdk: f.sdk, decodeAudio: async () => ({ duration: 0.01 }), notify: (event) => events.push(event),
    createReceive: (onPcm, onFailure) => createBrowserReceive(onPcm, new URL('http://127.0.0.1/fixture.js'), onFailure),
  });
  await engine.connect(connection);
  await engine.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 10000 });
  processor.onprocessorerror?.(new Event('processorerror'));
  assert.equal(engine.state().connected, false);
  assert.equal(f.tracks[0].closed, true);
  assert.throws(() => engine.readFrames(), code('AUDIO_NOT_CONNECTED'));
  assert.equal(events.some((event) => event.type === 'disconnected' && event.reason === 'receive-failed'), true);
  await engine.disconnect();
  assert.equal(context.state, 'closed');
});

function playwrightFixture(t: TestContext) {
  const page = Object.assign(new EventEmitter(), {
    async exposeBinding() {}, async goto() {}, async waitForFunction() {},
    async evaluate({ method }: { method: AudioBridgeMethod }) {
      return { ok: true, value: { connected: method !== 'disconnect', publishing: false, source: null, canPublish: false, remoteAudioUsers: [], permissionState: method === 'disconnect' ? 'disconnected' : 'audience' } };
    },
  });
  const context = { async addInitScript() {}, async newPage() { return page; }, async close() {} };
  const browser = Object.assign(new EventEmitter(), { async newContext() { return context; }, async close() {}, isConnected: () => false });
  t.mock.method(chromium, 'launch', async () => browser as unknown as Browser);
  return { page, browser };
}

test('a production bridge renderer crash invalidates the public connection with a sanitized reason', async (t) => {
  const { page } = playwrightFixture(t), callbacks: { reason: string }[] = [];
  let listener!: ControlListener;
  const runtime = createAudioController({
    createBridge: createBrowserBridge,
    createPubNub: () => ({
      addListener(value) { listener = value; },
      subscribe() { queueMicrotask(() => listener.status({ category: 'PNConnectedCategory' })); },
      removeAllListeners() {}, unsubscribeAll() {}, destroy() {},
    }),
    onDisconnected: (event) => callbacks.push(event),
  });
  t.after(() => runtime.disconnect());
  await runtime.connect(connection);
  assert.equal(runtime.state().connected, true);
  page.emit('crash');
  assert.equal(runtime.state().connected, false);
  assert.equal(runtime.state().permissionState, 'reconnect-required');
  assert.deepEqual(callbacks, [{ reason: 'browser-crashed' }]);
});

test('a failed owning-browser close remains unconfirmed even when its transport is disconnected', async (t) => {
  const { browser } = playwrightFixture(t);
  const bridge = await createBrowserBridge(() => {});
  browser.close = async () => { throw new Error('fixture private shutdown failure'); };
  t.after(async () => { browser.close = async () => {}; await bridge.close(); });
  assert.equal(browser.isConnected(), false);
  await assert.rejects(bridge.close(), code('AUDIO_DISCONNECT_FAILED'));
  browser.close = async () => {};
  await bridge.close();
});

function controllerLifecycleFixture(bridgeReady?: Promise<void>) {
  const bridges: { bridge: AudioBridge; state: AudioMediaState; closeFails: boolean; disconnectFails: boolean; closed: boolean; stopResult: Promise<AudioMediaState> | undefined; permissionResult: Promise<AudioMediaState> | undefined }[] = [];
  const controls: { listener: ControlListener | undefined; destroyed: boolean }[] = [];
  const runtime = createAudioController({
    async createBridge() {
      const model = { bridge: undefined as unknown as AudioBridge, state: disconnectedState(), closeFails: false, disconnectFails: false, closed: false, stopResult: undefined as Promise<AudioMediaState> | undefined, permissionResult: undefined as Promise<AudioMediaState> | undefined };
      model.bridge = {
        async call(method, input) {
          if (method === 'connect') model.state = { ...disconnectedState(), connected: true, permissionState: 'audience' };
          else if (method === 'setPermission') {
            if (typeof input === 'object' && input !== null && model.permissionResult) return model.permissionResult;
          } else if (method === 'stopPublishing' && model.stopResult) return model.stopResult;
          else if (method === 'disconnect') {
            if (model.disconnectFails) throw new Error('fixture disconnect failed');
            model.state = disconnectedState();
          }
          return { ...model.state, remoteAudioUsers: [...model.state.remoteAudioUsers] };
        },
        async close() {
          if (model.closeFails) throw new Error('fixture browser close failed');
          model.closed = true;
        },
      };
      bridges.push(model);
      await bridgeReady;
      return model.bridge;
    },
    createPubNub() {
      const model = { listener: undefined as ControlListener | undefined, destroyed: false };
      controls.push(model);
      return {
        addListener(listener) { model.listener = listener; },
        subscribe() { queueMicrotask(() => model.listener?.status({ category: 'PNConnectedCategory' })); },
        removeAllListeners() {}, unsubscribeAll() {}, destroy() { model.destroyed = true; },
      };
    },
  });
  return { runtime, bridges, controls };
}

test('unconfirmed shutdown retains ownership until an explicit successful cleanup', async () => {
  const f = controllerLifecycleFixture();
  await f.runtime.connect(connection);
  f.bridges[0].disconnectFails = true; f.bridges[0].closeFails = true;
  await assert.rejects(f.runtime.disconnect(), code('AUDIO_DISCONNECT_FAILED'));
  assert.equal(f.runtime.state().connected, true);
  assert.equal(f.runtime.state().permissionState, 'reconnect-required');
  assert.equal(f.runtime.state().canPublish, false);
  await assert.rejects(f.runtime.connect(connection), code('AUDIO_BUSY'));
  f.bridges[0].closeFails = false;
  await f.runtime.disconnect();
  assert.equal(f.bridges[0].closed, true);
  assert.equal(f.runtime.state().connected, false);
  await f.runtime.connect(connection);
  assert.equal(f.runtime.state().connected, true);
  await f.runtime.disconnect();
});

test('confirmed engine stop retains cleanup ownership until the owning browser closes', async () => {
  const f = controllerLifecycleFixture();
  await f.runtime.connect(connection);
  f.bridges[0].closeFails = true;
  await assert.rejects(f.runtime.disconnect(), code('AUDIO_DISCONNECT_FAILED'));
  assert.equal(f.runtime.state().permissionState, 'reconnect-required');
  assert.equal(f.bridges[0].state.connected, false);
  assert.equal(f.bridges[0].closed, false);
  await assert.rejects(f.runtime.connect(connection), code('AUDIO_BUSY'));
  f.bridges[0].closeFails = false;
  await f.runtime.disconnect();
  assert.equal(f.bridges[0].closed, true);
  assert.equal(f.runtime.state().connected, false);
});

test('a late stopped state from an old bridge cannot overwrite a new connection', async () => {
  const f = controllerLifecycleFixture(), stopped = deferred<AudioMediaState>();
  await f.runtime.connect(connection);
  f.bridges[0].stopResult = stopped.promise;
  const oldStop = f.runtime.stopPublishing();
  const rejection = assert.rejects(oldStop, code('AUDIO_CANCELLED'));
  await f.runtime.disconnect();
  await f.runtime.connect(connection);
  stopped.resolve(disconnectedState());
  await rejection;
  assert.equal(f.runtime.state().connected, true);
  assert.equal(f.controls[1].destroyed, false);
  await f.runtime.disconnect();
});

test('an old permission failure cannot destroy a reconnected control transport', async () => {
  const f = controllerLifecycleFixture(), permission = deferred<AudioMediaState>();
  await f.runtime.connect(connection);
  f.bridges[0].permissionResult = permission.promise;
  f.controls[0].listener!.message({ channel: 'channel_all.isolated-fixture', message: { action: 'remove_speaker', user_id: 42 } });
  await f.runtime.disconnect();
  await f.runtime.connect(connection);
  permission.reject(new Error('obsolete permission failure'));
  await flush();
  assert.equal(f.runtime.state().connected, true);
  assert.equal(f.controls[1].destroyed, false);
  await f.runtime.disconnect();
});

test('cancelling pending bridge creation closes the eventual bridge without creating control', async () => {
  const ready = deferred(), f = controllerLifecycleFixture(ready.promise);
  const connecting = f.runtime.connect(connection);
  const rejection = assert.rejects(connecting, code('AUDIO_CANCELLED'));
  await f.runtime.disconnect();
  await assert.rejects(f.runtime.connect(connection), code('AUDIO_BUSY'));
  ready.resolve();
  await rejection;
  assert.equal(f.bridges[0].closed, true);
  assert.equal(f.controls.length, 0);
  assert.equal(f.runtime.state().connected, false);
});

for (const reason of ['browser-closed', 'rtc-token-expired', 'receive-failed', 'fixture-private-secret']) {
  test(`transport lifecycle reports a closed reason for ${reason === 'fixture-private-secret' ? 'unknown input' : reason}`, async () => {
    const f = controllerFixture(); await f.runtime.connect(connection);
    f.notify({ type: 'disconnected', reason });
    assert.equal(f.runtime.state().connected, false);
    assert.deepEqual(f.callbacks, [{ reason: reason === 'fixture-private-secret' ? 'transport-disconnected' : reason }]);
    assert.equal(JSON.stringify(f.callbacks).includes('secret'), false);
    await f.runtime.disconnect();
  });
}

// ---- Streaming agent publication ----
function streamFixture({ capacity = Infinity }: { capacity?: number } = {}) {
  const base = fixture();
  const opened: { options: BrowserStreamOptions; written: Int16Array[]; armed: boolean; closed: boolean }[] = [];
  const engine = createMediaEngine({ sdk: base.sdk,
    createReceive: async () => ({ attach: () => ({ disconnect() {} }), setActive() {}, close: async () => {} }),
    decodeAudio: async () => ({ duration: 0.01 }), notify: (event) => base.events.push(event),
    schedule: (callback) => { const id = Symbol(); base.timers.set(id, callback); return id; }, cancelTimer: (id) => base.timers.delete(id),
    async createStream(options) {
      const record = { options, written: [] as Int16Array[], armed: false, closed: false };
      opened.push(record);
      let buffered = 0;
      return { track: {} as MediaStreamTrack, arm() { record.armed = true; },
        write(pcm) { if (buffered + pcm.length > capacity) return -1; buffered += pcm.length; record.written.push(pcm); return buffered; },
        async close() { record.closed = true; } };
    } });
  return { ...base, engine, opened };
}
const pcmBase64 = (...samples: number[]) => Buffer.from(Int16Array.from(samples).buffer).toString('base64');

test('a stream publishes written PCM in order at the declared rate and reports what is still buffered', async () => {
  const f = streamFixture();
  await f.engine.connect(connection);
  const state = await f.engine.publishAgentStream({ sampleRate: 24000, maxDurationMs: 60000 });
  assert.equal(state.publishing, true); assert.equal(state.source, 'agent');
  assert.equal(f.rtc.role, 'host'); assert.equal(f.micCalls, 0);
  assert.deepEqual({ rate: f.opened[0].options.sampleRate, idle: f.opened[0].options.idleMs, armed: f.opened[0].armed }, { rate: 24000, idle: 1500, armed: true });
  assert.deepEqual(f.engine.writeAgentAudio({ data: pcmBase64(1, -2, 32767, -32768) }), { bufferedMs: 4000 / 24000 });
  assert.deepEqual(f.engine.writeAgentAudio({ data: pcmBase64(5, 6) }), { bufferedMs: 6000 / 24000 });
  assert.deepEqual(f.opened[0].written.map((chunk) => [...chunk]), [[1, -2, 32767, -32768], [5, 6]]);
  await f.engine.disconnect();
});

test('a drained stream ends its own publication and later writes are refused, not queued', async () => {
  const f = streamFixture();
  await f.engine.connect(connection);
  await f.engine.publishAgentStream({ sampleRate: 16000, maxDurationMs: 60000, idleMs: 500 });
  assert.equal(f.opened[0].options.idleMs, 500);
  f.opened[0].options.onIdle(); await flush();
  assert.equal(f.engine.state().publishing, false); assert.equal(f.rtc.role, 'audience');
  assert.equal(f.opened[0].closed, true); assert.equal(f.tracks[0].closed, true);
  assert.throws(() => f.engine.writeAgentAudio({ data: pcmBase64(1) }), code('AUDIO_STREAM_CLOSED'));
  assert.equal(f.opened[0].written.length, 0);
  // A new explicit stream is a new source, not a resumption.
  await f.engine.publishAgentStream({ sampleRate: 16000, maxDurationMs: 60000 });
  f.engine.writeAgentAudio({ data: pcmBase64(9) });
  assert.equal(f.opened[1].written.length, 1);
  await f.engine.disconnect();
});

test('a stream is bounded by its deadline, its buffer and explicit stop', async () => {
  const f = streamFixture({ capacity: 3 });
  await f.engine.connect(connection);
  await f.engine.publishAgentStream({ sampleRate: 8000, maxDurationMs: 1000 });
  await assert.rejects(f.engine.publishAgentStream({ sampleRate: 8000, maxDurationMs: 1000 }), code('AUDIO_BUSY'));
  await assert.rejects(f.engine.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 }), code('AUDIO_BUSY'));
  f.engine.writeAgentAudio({ data: pcmBase64(1, 2) });
  assert.throws(() => f.engine.writeAgentAudio({ data: pcmBase64(3, 4) }), code('AUDIO_STREAM_OVERFLOW'));
  assert.equal(f.opened[0].written.length, 1);
  assert.equal(f.engine.state().publishing, true);
  [...f.timers.values()][0](); await flush();
  assert.equal(f.engine.state().publishing, false); assert.equal(f.opened[0].closed, true);
  await f.engine.publishAgentStream({ sampleRate: 8000, maxDurationMs: 1000 });
  await f.engine.stopPublishing();
  assert.equal(f.opened[1].closed, true);
  assert.throws(() => f.engine.writeAgentAudio({ data: pcmBase64(1) }), code('AUDIO_STREAM_CLOSED'));
  await f.engine.disconnect();
});

test('stream rate, duration, idle and PCM bounds reject before any stream or track exists', async () => {
  const f = streamFixture();
  await f.engine.connect(connection);
  for (const input of [{ sampleRate: 7999, maxDurationMs: 1000 }, { sampleRate: 48001, maxDurationMs: 1000 }, { sampleRate: 24000.5, maxDurationMs: 1000 },
    { sampleRate: 24000, maxDurationMs: 300001 }, { sampleRate: 24000, maxDurationMs: 0 }, { sampleRate: 24000 }, { sampleRate: 24000, maxDurationMs: 1000, idleMs: 249 },
    { sampleRate: 24000, maxDurationMs: 1000, idleMs: 10001 }, { sampleRate: 24000, maxDurationMs: 1000, url: 'https://example.invalid/secret' }, null]) {
    await assert.rejects(f.engine.publishAgentStream(input), code('INVALID_AUDIO_INPUT'));
  }
  assert.equal(f.opened.length, 0); assert.equal(f.tracks.length, 0); assert.equal(f.rtc.role, 'audience');
  await f.engine.publishAgentStream({ sampleRate: 24000, maxDurationMs: 300000 });
  for (const input of [{ data: '' }, { data: 'AQ==' }, { data: 'not base64!' }, { data: 'A'.repeat(640004) }, { pcm: Uint8Array.of(1, 2) }, null]) {
    assert.throws(() => f.engine.writeAgentAudio(input), code('INVALID_AUDIO_INPUT'));
  }
  assert.equal(f.opened[0].written.length, 0);
  await f.engine.disconnect();
});

test('stage revocation closes an open stream and audience cannot start one', async () => {
  const f = streamFixture();
  await f.engine.connect(connection);
  await f.engine.publishAgentStream({ sampleRate: 24000, maxDurationMs: 60000 });
  await f.engine.setPermission(false, { revoked: true });
  assert.equal(f.opened[0].closed, true); assert.equal(f.tracks[0].closed, true);
  assert.throws(() => f.engine.writeAgentAudio({ data: pcmBase64(1) }), code('AUDIO_PERMISSION_REQUIRED'));
  await assert.rejects(f.engine.publishAgentStream({ sampleRate: 24000, maxDurationMs: 60000 }), code('AUDIO_PERMISSION_REQUIRED'));
  assert.equal(f.opened.length, 1);
  await f.engine.disconnect();
});

test('a failed stream publish closes the stream and track and hides the SDK exception', async () => {
  const f = streamFixture();
  await f.engine.connect(connection);
  f.rtc.publish = async () => { throw new Error('publish secret'); };
  await assert.rejects(f.engine.publishAgentStream({ sampleRate: 24000, maxDurationMs: 60000 }), (error: unknown) => code('AUDIO_PUBLISH_FAILED')(error) && error.diagnostics.phase === 'publish-track');
  assert.equal(f.opened[0].closed, true); assert.equal(f.tracks[0].closed, true); assert.equal(f.opened[0].armed, false);
  assert.equal(f.engine.state().publishing, false);
  await f.engine.disconnect();
});

test('playout plays queued samples in order, fills underrun with silence and idles only once armed', () => {
  const playout = new PcmPlayout(8000);
  const block = new Float32Array(4);
  assert.deepEqual(playout.render(block), { played: null, idle: false });
  playout.push(Int16Array.of(16384, -16384, 32767)); playout.push(Int16Array.of(-32768, 8192));
  assert.deepEqual(playout.render(block), { played: null, idle: false });
  assert.deepEqual([...block], [0.5, -0.5, 32767 / 32768, -1]);
  // Queue runs dry mid-block: remaining frames are silence and progress is reported immediately.
  assert.deepEqual(playout.render(block), { played: 5, idle: false });
  assert.deepEqual([...block], [0.25, 0, 0, 0]);
  // Unarmed silence never idles.
  for (let i = 0; i < 5000; i++) assert.equal(playout.render(block).idle, false);
  playout.arm(1);
  assert.equal(playout.render(block).idle, false);
  assert.equal(playout.render(block).idle, true);
  assert.equal(playout.render(block).idle, false);
  // New audio after re-arming resets the idle clock.
  playout.arm(1); playout.push(Int16Array.of(1, 1, 1, 1));
  assert.equal(playout.render(block).idle, false);
  assert.equal(playout.render(block).idle, false);
  assert.equal(playout.render(block).idle, true);
  assert.throws(() => new PcmPlayout(0));
});

test('the controller carries stream PCM across the bridge as exact little-endian bytes behind stage checks', async () => {
  const stream = streamFixture();
  const f = controllerFixture({ base: stream });
  await f.runtime.connect({ ...connection, initialUsers: [{ user_id: 42, is_speaker: false }] });
  await assert.rejects(f.runtime.publishAgentStream({ sampleRate: 24000, maxDurationMs: 1000 }), code('AUDIO_PERMISSION_REQUIRED'));
  await assert.rejects(f.runtime.writeAgentAudio({ pcm: Uint8Array.of(1, 0) }), code('AUDIO_PERMISSION_REQUIRED'));
  f.listener.message({ channel: 'channel_all.isolated-fixture', message: { action: 'add_speaker', user_profile: { user_id: 42 } } }); await flush();
  for (const pcm of [new Uint8Array(0), Uint8Array.of(1), Uint8Array.of(1, 2, 3), new Uint8Array(480002)]) {
    await assert.rejects(f.runtime.writeAgentAudio({ pcm }), code('INVALID_AUDIO_INPUT'));
  }
  await assert.rejects(f.runtime.writeAgentAudio({ pcm: Uint8Array.of(1, 0) }), code('AUDIO_STREAM_CLOSED'));
  assert.equal((await f.runtime.publishAgentStream({ sampleRate: 24000, maxDurationMs: 1000 })).source, 'agent');
  // A view into a larger buffer must send only its own bytes.
  const backing = Uint8Array.of(9, 9, 1, 0, 254, 255, 9, 9);
  assert.deepEqual(await f.runtime.writeAgentAudio({ pcm: backing.subarray(2, 6) }), { bufferedMs: 2000 / 24000 });
  assert.deepEqual(stream.opened[0].written.map((chunk) => [...chunk]), [[1, -2]]);
  f.listener.message({ channel: 'channel_user.isolated-fixture.42', message: { action: 'uninvite_speaker' } }); await flush();
  assert.equal(stream.opened[0].closed, true);
  await assert.rejects(f.runtime.writeAgentAudio({ pcm: Uint8Array.of(1, 0) }), code('AUDIO_PERMISSION_REQUIRED'));
  await f.runtime.disconnect();
});
