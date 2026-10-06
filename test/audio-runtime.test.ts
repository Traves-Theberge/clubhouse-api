import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMediaEngine, AudioRuntimeError, validateConnection, callMediaEngine } from '../src/audio/media-engine.js';
import { createAudioController } from '../src/audio/controller.js';
import { PcmRing, PcmResampler } from '../src/audio/pcm.js';
import type { LocalAudioTrack, RtcClient, RemoteAudioUser, AudioEvent, AudioNotify, ControlListener, MediaSdk, AudioBridgeMethod } from '../src/audio/media-types.js';
import type { AudioTimer } from '../src/audio/media-engine.js';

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
    createMicrophoneAudioTrack: async () => { micCalls++; return track(); }, createBufferSourceAudioTrack: async () => track() };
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

function controllerFixture({ confirmed = true } = {}) {
  const f = fixture(); let listener!: ControlListener, closed = false, notify!: AudioNotify;
  const control = { addListener(value: ControlListener) { listener = value; }, subscribe() { if (confirmed) queueMicrotask(() => listener.status({ category: 'PNConnectedCategory' })); }, removeAllListeners() {}, unsubscribeAll() {}, destroy() { closed = true; } };
  const callbacks: { reason: string }[] = [];
  const runtime = createAudioController({ createBridge: async (callback) => {
    notify = callback;
    return { async call(method: AudioBridgeMethod, input?: unknown) {
      const value = await callMediaEngine(f.engine, method, input);
      if (['connect', 'setPermission', 'publishMicrophone', 'publishFile', 'publishAgent', 'stopPublishing'].includes(method)) callback({ type: 'state', state: f.engine.state() });
      return value;
    }, close: async () => {} };
  }, createPubNub: () => control, onDisconnected: (value) => callbacks.push(value) });
  return { ...f, runtime, callbacks, get listener() { return listener; }, get closed() { return closed; }, notify: (event: AudioEvent) => notify(event) };
}

test('initial speaker cannot publish until control subscription is confirmed', async () => {
  const f = controllerFixture({ confirmed: false }); const connecting = f.runtime.connect(connection);
  await flush(); assert.equal(f.runtime.state().canPublish, false);
  await assert.rejects(f.runtime.publishMicrophone({ maxDurationMs: 100 }), code('AUDIO_NOT_CONNECTED'));
  await assert.rejects(f.runtime.publishAgent({ bytes: Uint8Array.of(1), mimeType: 'audio/wav', maxDurationMs: 100 }), code('AUDIO_NOT_CONNECTED'));
  f.listener.status({ category: 'PNConnectedCategory' }); await connecting;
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
  assert.equal(f.runtime.state().canPublish, false); assert.equal(f.runtime.state().source, null);
  await assert.rejects(f.runtime.publishAgent(input), code('AUDIO_NOT_CONNECTED'));
  assert.equal(f.micCalls, 0);
  await f.runtime.disconnect();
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
