import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { CookieJar } from 'tough-cookie';
import { BASE_URL, compileContract, loadSpecification } from '../src/contract.js';
import { saveSession } from '../src/session.js';
import { forgetProtectedSession } from '../src/protection.js';
import { acquireLocalLease, createRateLimiter } from '../src/rate-limit.js';
import { AudioRuntimeError } from '../src/audio/media-engine.js';
import { createAudioService, type AudioService, type AudioSource, type AgentAudioInput, type ReceiveInput, type FileAudioInput, type ReceiveEvent } from '../src/audio-service.js';
import { MAX_AUDIO_BYTES, saveAudioPolicy, type AudioPolicy, type AudioGrant } from '../src/audio-policy.js';
import { TranscriptionError, type PCMInput, type TranscriptionResult } from '../src/transcription.js';
import { actionableError } from '../src/errors.js';
import type { ApiEnvelope } from '../src/api-types.js';
import type { AudioMediaState, AudioRuntimeOptions } from '../src/audio-runtime.js';

interface FixtureOptions {
  agentAudio?: boolean; noGrants?: boolean; stage?: boolean; audioLockDir?: string; frames?: unknown[];
  userId?: unknown; joinedUserId?: unknown; joinedChannel?: string; private?: boolean; publicRoom?: boolean; visibilityType?: string | null; grantVisibility?: 'public' | 'house' | 'club';
  leaveBlocked?: boolean; meFailure?: ApiEnvelope; joinFailure?: ApiEnvelope; presenceFailure?: ApiEnvelope;
  disconnectFailure?: boolean;
  onMe?: () => void | Promise<void>; onJoin?: () => void | Promise<void>; onCancel?: () => void | Promise<void>; onRead?: () => void | Promise<void>;
  onPublish?: (source: AudioSource) => void | Promise<void>;
  transcribe?: (input: PCMInput) => Promise<TranscriptionResult>;
}
interface Deferred<T> { promise: Promise<T>; resolve(value: T | PromiseLike<T>): void; reject(reason?: unknown): void }
type CounterKey = 'me' | 'joins' | 'leaves' | 'pings' | 'starts' | 'microphone' | 'file' | 'agent' | 'stops' | 'reads' | 'transcribers' | 'recognitions' | 'cancels' | 'closes';
interface AudioFixture {
  service: AudioService; counters: Record<CounterKey, number>; policy: AudioPolicy; policyFile: string; grant: AudioGrant;
  directory: string; frames: unknown[]; recognitionInputs: PCMInput[]; options: FixtureOptions;
  streamed: Uint8Array[]; streams: unknown[];
  tickRead(stop?: () => boolean): Promise<void>; save(): Promise<void>; advance(ms: number): void; revokeStage(): void; loseControl(): void;
}
function eventOf<K extends ReceiveEvent['type']>(event: ReceiveEvent | undefined, type: K): Extract<ReceiveEvent, { type: K }> {
  assert.ok(event?.type === type);
  return event as Extract<ReceiveEvent, { type: K }>;
}

const channel = 'private-fixture';
const emptyFrames = { available: false, format: 'pcm16', sampleRate: 16000, channels: 1, durationMs: 0, data: '' };
const generated = (): AgentAudioInput => ({ bytes: new Uint8Array(Buffer.from('RIFF0000WAVEgenerated-audio')), mimeType: 'audio/wav', maxDurationMs: 1000 });
const frame = (pcm: Uint8Array, extra: Record<string, unknown> = {}) => ({ available: true, format: 'pcm16', sampleRate: 16000, channels: 1, durationMs: pcm.byteLength / 32, data: Buffer.from(pcm).toString('base64'), ...extra });
const recognized = (text = 'Fixture recognition.'): TranscriptionResult => ({ backend: 'local-whisper', model: 'base', language: 'en', text, segments: [{ startMs: 0, endMs: 1, text }] });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'], reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 2000; attempt++) { if (predicate()) return; await flush(); }
  assert.fail('The expected observable audio lifecycle transition did not complete.');
}
async function fixture(t: TestContext, options: FixtureOptions = {}): Promise<AudioFixture> {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-audio-policy-'));
  const policyFile = join(directory, 'audio-policy.json');
  let clock = 1000, hooks: AudioRuntimeOptions | undefined;
  const grant: AudioGrant = { channel, expiresAt: 61000, privateOnly: options.grantVisibility === undefined, ...(options.grantVisibility ? { visibility: options.grantVisibility } : {}), receive: true, microphone: true, agentAudio: options.agentAudio === true, fileIds: [] };
  const policy: AudioPolicy = { version: 1, files: [], grants: options.noGrants ? [] : [grant] };
  await saveAudioPolicy(policy, policyFile);
  const counters = { me: 0, joins: 0, leaves: 0, pings: 0, starts: 0, microphone: 0, file: 0, agent: 0, stops: 0, reads: 0, transcribers: 0, recognitions: 0, cancels: 0, closes: 0 };
  const frames: unknown[] = [...(options.frames ?? [])], recognitionInputs: PCMInput[] = [];
  const streamed: Uint8Array[] = [], streams: unknown[] = [];
  let media: AudioMediaState = { connected: false, publishing: false, source: null, canPublish: options.stage !== false, permissionState: options.stage === false ? 'audience' : 'speaker', remoteAudioUsers: [] };
  const service = await createAudioService({
    policyFile, audioLockDir: options.audioLockDir ?? join(directory, 'audio.lock'), now: () => clock,
    async createTranscriber() {
      counters.transcribers++;
      return {
        state: () => ({ configured: Boolean(options.transcribe), backend: 'local-whisper', model: options.transcribe ? 'base' : null, busy: false }),
        async transcribe(input) {
          counters.recognitions++; recognitionInputs.push(input);
          if (options.transcribe) return options.transcribe(input);
          throw new TranscriptionError('TRANSCRIPTION_NOT_CONFIGURED');
        },
        async cancel() { counters.cancels++; await options.onCancel?.(); },
        async close() { counters.closes++; },
      };
    },
    createApiClient({ onPrivateResult }) {
      return { async call(name, args) {
        assert.ok(args !== null && typeof args === 'object' && !Array.isArray(args));
        const channelArgs = args as Record<string, unknown>;
        if (name === 'me') {
          counters.me++;
          await options.onMe?.();
          return options.meFailure ?? { ok: true, status: 200, data: { user_profile: { user_id: options.userId ?? 7 } }, error: null };
        }
        if (name === 'join_channel') {
          counters.joins++;
          assert.equal(channelArgs.channel, channel);
          await options.onJoin?.();
          if (options.joinFailure) return options.joinFailure;
          assert.ok(onPrivateResult);
          await onPrivateResult(name, {
            channel: options.joinedChannel ?? channel, is_private: options.private !== false, is_public_room: options.publicRoom === true,
            privacy_settings: options.visibilityType === null ? undefined : { type: options.visibilityType ?? 'dm' },
            token: 'fixture-rtc-secret', pubnub_token: 'fixture-control-secret', users: [{ user_id: options.joinedUserId ?? options.userId ?? 7, is_speaker: true }],
          });
          return { ok: true, status: 200, data: { success: true }, error: null };
        }
        if (name === 'leave_channel') {
          counters.leaves++;
          assert.equal(channelArgs.channel, channel);
          return options.leaveBlocked ? { ok: false, status: null, data: null, error: actionableError('RATE_LIMITED', 'Fixture control-plane failure.', { requestAttempted: false, retryAfterMs: 5000 }) } : { ok: true, status: 200, data: { success: true }, error: null };
        }
        if (name === 'active_ping') {
          counters.pings++;
          assert.equal(channelArgs.channel, channel);
          return options.presenceFailure ?? { ok: true, status: 200, data: { success: true }, error: null };
        }
        assert.fail(`Unexpected control-plane operation: ${name}`);
      } };
    },
    createRuntime(callbacks) {
      hooks = callbacks;
      async function start(source: AudioSource) {
        if (media.publishing) throw new AudioRuntimeError('AUDIO_BUSY');
        counters[source]++; media.publishing = true; media.source = source;
        await options.onPublish?.(source);
      }
      return {
        state: () => ({ ...media }),
        async connect(input) { assert.equal(input.userId, options.userId ?? 7); counters.starts++; media.connected = true; },
        async disconnect() {
          if (options.disconnectFailure) throw new AudioRuntimeError('AUDIO_DISCONNECT_FAILED');
          media.connected = false; media.publishing = false; media.source = null;
        },
        async stopPublishing() { counters.stops++; media.publishing = false; media.source = null; },
        publishMicrophone: () => start('microphone'),
        publishFile: () => start('file'),
        publishAgent: () => start('agent'),
        async publishAgentStream(input) { await start('agent'); streams.push(input); },
        async writeAgentAudio({ pcm }) { streamed.push(pcm); return { bufferedMs: streamed.reduce((total, chunk) => total + chunk.byteLength, 0) / 48 }; },
        async readFrames() { counters.reads++; await options.onRead?.(); return frames.shift() ?? emptyFrames; },
      };
    },
  });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  async function tickRead(stop = () => false) {
    const target = counters.reads + 1;
    for (let attempt = 0; attempt < 2000; attempt++) {
      t.mock.timers.tick(100);
      await flush();
      if (stop()) return;
      if (counters.reads >= target) return;
    }
    assert.fail('The receive producer did not drain on its next interval.');
  }
  return {
    service, counters, policy, policyFile, grant, directory, frames, recognitionInputs, options, tickRead, streamed, streams,
    save: () => saveAudioPolicy(policy, policyFile),
    advance: (ms: number) => { clock += ms; },
    revokeStage() { media.canPublish = false; media.permissionState = 'audience'; media.publishing = false; media.source = null; hooks?.onPermissionRevoked?.({ reason: 'stage-permission-revoked' }); },
    loseControl() { media.canPublish = false; media.connected = false; hooks?.onDisconnected?.({ reason: 'control-disconnected' }); },
  };
}
async function approvedFile(f: AudioFixture) {
  const path = join(f.directory, 'approved.wav'), bytes = Buffer.from('RIFF0000WAVEoriginal-samples');
  await writeFile(path, bytes);
  f.policy.files.push({ id: 'approved', path: await realpath(path), mimeType: 'audio/wav', sha256: createHash('sha256').update(bytes).digest('hex') });
  f.grant.fileIds.push('approved'); await f.save();
  return path;
}
const publications: Record<AudioSource, (service: AudioService) => Promise<ApiEnvelope>> = {
  agent: (service) => service.publishAgent(generated()),
  microphone: (service) => service.publishMicrophone({ maxDurationMs: 1000 }),
  file: (service) => service.publishFile({ fileId: 'approved', maxDurationMs: 1000 }),
};

test('current grants can authorize a service created with no startup grants', async (t) => {
  const f = await fixture(t, { noGrants: true });
  assert.equal((await f.service.connect({ channel })).error?.code, 'AUDIO_NOT_AUTHORIZED');
  assert.equal(f.counters.me, 0);
  f.policy.grants.push(f.grant); await f.save();
  assert.equal((await f.service.connect({ channel })).ok, true);
  assert.equal(f.service.state().connected, true);
  assert.equal(f.service.state().publishing, false);
  assert.equal(f.counters.transcribers, 0);
  const status = await f.service.status();
  assert.ok(status.ok && status.data);
  assert.equal(status.data.grants[0].receive, true);
});

test('foreign and expired grants prevent control-plane joins', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.service.connect({ channel: 'unapproved-room' })).error?.code, 'AUDIO_NOT_AUTHORIZED');
  f.advance(61000);
  assert.equal((await f.service.connect({ channel })).error?.code, 'AUDIO_NOT_AUTHORIZED');
  assert.equal(f.counters.joins, 0);
});

test('each connection gets fresh protected identity and rejects nonnumeric identity', async (t) => {
  const options: FixtureOptions = { userId: 7 }, f = await fixture(t, options);
  assert.equal((await f.service.connect({ channel })).ok, true);
  await f.service.disconnect();
  options.userId = 11;
  assert.equal((await f.service.connect({ channel })).ok, true);
  assert.equal(f.counters.me, 2);
  await f.service.disconnect();
  for (const userId of ['11', 0, 4294967296]) {
    options.userId = userId;
    assert.equal((await f.service.connect({ channel })).error?.code, 'IDENTITY_REQUIRED');
  }
  assert.equal(f.counters.joins, 2);
});

test('protected me failure and missing membership identity never start RTC', async (t) => {
  const denied = await fixture(t, { meFailure: { ok: false, status: 401, data: null, error: actionableError('AUTHENTICATION_REQUIRED', 'Fixture control-plane failure.') } });
  assert.equal((await denied.service.connect({ channel })).error?.code, 'AUTHENTICATION_REQUIRED');
  assert.equal(denied.counters.joins, 0);
  const mismatch = await fixture(t, { joinedUserId: 8 });
  assert.equal((await mismatch.service.connect({ channel })).error?.code, 'AUDIO_JOIN_CONTRACT_UNKNOWN');
  assert.equal(mismatch.counters.starts, 0);
  assert.equal(mismatch.counters.leaves, 1);
});

test('a grant naming a broader visibility admits exactly that visibility and nothing else', async (t) => {
  const approved = await fixture(t, { grantVisibility: 'public', visibilityType: 'public', private: false });
  const connected = await approved.service.connect({ channel });
  assert.equal(connected.ok, true);
  assert.equal(approved.counters.starts, 1);
  for (const options of [
    { visibilityType: 'house' }, { visibilityType: 'dm' }, { visibilityType: null }, { visibilityType: 'private-unrecognized-value' },
    { visibilityType: 'public', joinedChannel: 'different-room' },
  ]) {
    const f = await fixture(t, { grantVisibility: 'public', ...options }), result = await f.service.connect({ channel });
    assert.equal(result.error?.code, 'ROOM_VISIBILITY_MISMATCH');
    assert.equal(f.counters.starts, 0);
    assert.equal(f.counters.leaves, 1);
    assert.equal(result.error?.details.context?.requiredVisibilityType, 'public');
    assert.equal(JSON.stringify(result).includes('fixture-rtc-secret'), false);
  }
});

test('only exact DM visibility permits RTC; broader, absent and contradictory privacy fails closed', async (t) => {
  for (const options of [
    ...['house', 'friend', 'friend_of_friend', 'public', 'social', 'club', 'closed', 'private-unrecognized-value', null].map((visibilityType) => ({ visibilityType })),
    { private: false }, { publicRoom: true }, { joinedChannel: 'different-private-room' },
  ]) {
    const f = await fixture(t, options), result = await f.service.connect({ channel });
    assert.equal(result.error?.code, 'PRIVATE_ROOM_UNVERIFIED');
    assert.equal(f.counters.starts, 0);
    assert.equal(f.counters.leaves, 1);
    assert.equal(result.error?.details.context?.requiredVisibilityType, 'dm');
    assert.equal(JSON.stringify(result).includes('fixture-rtc-secret'), false);
    assert.equal(JSON.stringify(result).includes('fixture-control-secret'), false);
    assert.equal(JSON.stringify(result).includes('private-unrecognized-value'), false);
    await f.service.close();
  }
});

test('uncertain join membership is cleaned once, remains visible when leave fails, and blocks reconnect', async (t) => {
  const f = await fixture(t, { leaveBlocked: true, joinFailure: { ok: false, status: null, data: null, error: actionableError('REQUEST_TIMEOUT', 'Fixture control-plane failure.', { requestAttempted: true }) } });
  assert.equal((await f.service.connect({ channel })).error?.code, 'REQUEST_TIMEOUT');
  assert.equal(f.counters.leaves, 1);
  assert.equal(f.service.state().membership, 'unknown');
  assert.equal(f.service.state().remoteLeaveConfirmed, false);
  assert.equal((await f.service.connect({ channel })).error?.code, 'AUDIO_BUSY');
  await f.service.close();
  assert.equal(f.counters.leaves, 1);
});

test('unattempted join failures do not manufacture remote membership or send leave', async (t) => {
  const f = await fixture(t, { joinFailure: { ok: false, status: null, data: null, error: actionableError('RATE_LIMITED', 'Fixture control-plane failure.', { requestAttempted: false }) } });
  assert.equal((await f.service.connect({ channel })).error?.code, 'RATE_LIMITED');
  assert.equal(f.service.state().membership, 'none');
  assert.equal(f.service.state().remoteLeaveConfirmed, true);
  assert.equal(f.counters.leaves, 0);
});

test('disconnect during join prevents late RTC creation and attempts membership cleanup', async (t) => {
  const gate = deferred(), joined = deferred();
  const f = await fixture(t, { onJoin() { joined.resolve(); return gate.promise; } });
  const connecting = f.service.connect({ channel }); await joined.promise;
  assert.equal((await f.service.connect({ channel })).error?.code, 'AUDIO_BUSY');
  assert.equal((await f.service.disconnect()).error?.code, 'REMOTE_LEAVE_UNCONFIRMED');
  gate.resolve();
  assert.equal((await connecting).error?.code, 'AUDIO_CANCELLED');
  assert.equal(f.counters.starts, 0);
  assert.equal(f.counters.leaves, 1);
  assert.equal(f.service.state().membership, 'none');
});

test('unconfirmed explicit leave reports stopped local media without automatically retrying at shutdown', async (t) => {
  const f = await fixture(t, { leaveBlocked: true }); await f.service.connect({ channel });
  const result = await f.service.disconnect();
  assert.equal(result.error?.code, 'REMOTE_LEAVE_UNCONFIRMED');
  assert.equal(result.error?.details.context?.connected, false);
  assert.equal(result.error?.details.context?.membership, 'unknown');
  const leaveFailure = result.error?.details.context?.leaveFailure;
  assert.ok(leaveFailure !== null && typeof leaveFailure === 'object' && 'code' in leaveFailure);
  assert.equal(leaveFailure.code, 'RATE_LIMITED');
  assert.equal(result.error?.details.automaticRetry, false);
  await f.service.close(); assert.equal(f.counters.leaves, 1);
});

for (const source of Object.keys(publications) as AudioSource[]) {
  test(`${source} publication requires current operator approval and server stage permission`, async (t) => {
    const f = await fixture(t, { agentAudio: true, stage: false });
    if (source === 'file') await approvedFile(f);
    await f.service.connect({ channel });
    assert.equal((await publications[source](f.service)).error?.code, 'AUDIO_PERMISSION_REQUIRED');
    assert.equal(f.counters[source], 0);
    if (source === 'agent') f.grant.agentAudio = false;
    else if (source === 'microphone') f.grant.microphone = false;
    else f.grant.fileIds = [];
    await f.save();
    assert.equal((await publications[source](f.service)).error?.code, 'AUDIO_NOT_AUTHORIZED');
    assert.equal(f.counters[source], 0);
  });
  test(`${source} approval revoked during acquisition stops the source and cannot report success`, async (t) => {
    let f: AudioFixture;
    f = await fixture(t, { agentAudio: true, async onPublish() {
      if (source === 'agent') f.grant.agentAudio = false;
      else if (source === 'microphone') f.grant.microphone = false;
      else f.grant.fileIds = [];
      await f.save();
    } });
    if (source === 'file') await approvedFile(f);
    await f.service.connect({ channel });
    const result = await publications[source](f.service);
    assert.equal(result.error?.code, 'AUDIO_NOT_AUTHORIZED');
    assert.equal(result.error?.details.mutationMayHaveCompleted, true);
    assert.equal(f.service.state().publishing, false);
    assert.equal(f.counters.stops, 1);
    assert.equal(f.counters.cancels, 0);
  });
}

test('stop invalidates a pending grant check before microphone acquisition', async (t) => {
  const f = await fixture(t); await f.service.connect({ channel });
  const pending = f.service.publishMicrophone({ maxDurationMs: 1000 });
  await f.service.stopPublishing();
  assert.equal((await pending).error?.code, 'AUDIO_CANCELLED');
  assert.equal(f.counters.microphone, 0);
});

test('stage revocation during acquisition stops a late source without disconnecting receive transport', async (t) => {
  const gate = deferred(), acquiring = deferred();
  const f = await fixture(t, { agentAudio: true, onPublish() { acquiring.resolve(); return gate.promise; } });
  await f.service.connect({ channel });
  const pending = f.service.publishAgent(generated()); await acquiring.promise;
  f.revokeStage(); gate.resolve();
  assert.equal((await pending).error?.code, 'AUDIO_CANCELLED');
  assert.equal(f.service.state().publishing, false);
  assert.equal(f.service.state().connected, true);
  assert.equal(f.counters.cancels, 0);
});

test('changed approved bytes and arbitrary paths cannot substitute for approved files', async (t) => {
  const f = await fixture(t), path = await approvedFile(f); await f.service.connect({ channel });
  await writeFile(path, Buffer.from('RIFF0000WAVEreplaced-samples'));
  assert.equal((await f.service.publishFile({ fileId: 'approved', maxDurationMs: 1000 })).error?.code, 'AUDIO_FILE_CHANGED');
  const invalidPath: unknown = { path, maxDurationMs: 1000 }; // Deliberately bypass the typed API to verify foreign runtime input.
  assert.equal((await f.service.publishFile(invalidPath as FileAudioInput)).error?.code, 'INVALID_INPUT');
  assert.equal(f.counters.file, 0);
});

test('binary agent publication enforces container, MIME, bytes and finite duration bounds', async (t) => {
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  for (const args of [
    { ...generated(), bytes: 'base64-is-not-the-direct-contract' },
    { ...generated(), bytes: new Uint8Array(11) },
    { ...generated(), bytes: new Uint8Array(MAX_AUDIO_BYTES + 1) },
    { ...generated(), bytes: new Uint8Array(Buffer.from('not-an-audio-container')) },
    { ...generated(), mimeType: 'audio/mpeg' },
    { ...generated(), path: 'private-agent-file.wav' },
    ...[0, 30001, Infinity, NaN, 1.5].map((maxDurationMs) => ({ ...generated(), maxDurationMs })),
  ]) {
    const result = await f.service.publishAgent(args as AgentAudioInput); // Deliberately invalid binary and extra-field boundary fixtures.
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes('private-agent-file.wav'), false);
  }
  assert.equal(f.counters.agent, 0);
  const bytes = new Uint8Array(MAX_AUDIO_BYTES); bytes.set(Buffer.from('RIFF0000WAVE'));
  assert.equal((await f.service.publishAgent({ bytes, mimeType: 'audio/wav', maxDurationMs: 30000 })).ok, true);
  assert.equal(f.service.state().source, 'agent');
  assert.equal(f.counters.microphone, 0);
});

test('receiving yields direct mono16k PCM with stream-relative durations and does not initialize ASR when disabled', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pcm = Buffer.from([0, 0, 255, 127, 0, 128, 0, 0]), f = await fixture(t, { frames: [frame(pcm), frame(pcm)] });
  await f.service.connect({ channel });
  const stream = f.service.receive({ transcribe: false }), first = (await stream.next()).value;
  assert.ok(first?.type === 'audio'); assert.ok(first.pcm instanceof Uint8Array);
  assert.deepEqual(first.pcm, pcm);
  assert.equal(first.format, 'pcm16'); assert.equal(first.sampleRate, 16000); assert.equal(first.channels, 1);
  assert.equal(first.startMs, 0); assert.equal(first.durationMs, 0.25);
  const pending = stream.next(); await f.tickRead();
  const second = eventOf((await pending).value, 'audio');
  assert.equal(second.startMs, 0.25); assert.equal(second.durationMs, 0.25);
  assert.equal(f.counters.transcribers, 0);
  await stream.return();
});

test('empty remote buffers keep the stream waiting without fabricating audio, and iterator return releases its owner', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t); await f.service.connect({ channel });
  const unused = f.service.receive(); await unused.return(); assert.equal((await unused.next()).done, true);
  const stream = f.service.receive({ transcribe: false }); let delivered = false;
  const waiting = stream.next().then((result) => { delivered = true; return result; });
  await until(() => f.counters.reads === 1);
  assert.equal(eventOf((await f.service.receive().next()).value, 'error').error?.code, 'AUDIO_RECEIVE_BUSY');
  await f.tickRead(); await f.tickRead(); assert.equal(delivered, false);
  await stream.return(); assert.equal((await waiting).done, true);
  f.frames.push(frame(Buffer.alloc(32)));
  const next = f.service.receive({ transcribe: false }); assert.equal((await next.next()).value?.type, 'audio'); await next.return();
});

test('slow recognition never stalls PCM draining and emits explicit busy recognition gaps', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const jobs: Deferred<TranscriptionResult>[] = [], pcm = Buffer.alloc(3200, 17);
  const f = await fixture(t, { frames: [frame(pcm), frame(pcm), frame(pcm)], transcribe() { const job = deferred<TranscriptionResult>(); jobs.push(job); return job.promise; } });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 100 });
  assert.equal((await stream.next()).value?.type, 'audio'); await until(() => jobs.length === 1);
  const gapWaiting = stream.next(); await f.tickRead();
  assert.deepEqual((await gapWaiting).value, { type: 'transcription-gap', startMs: 100, durationMs: 100, reason: 'busy' });
  assert.equal(eventOf((await stream.next()).value, 'audio').startMs, 100);
  const thirdWaiting = stream.next(); await f.tickRead();
  assert.equal((await thirdWaiting).value?.type, 'transcription-gap');
  assert.equal(eventOf((await stream.next()).value, 'audio').startMs, 200);
  assert.equal(f.counters.recognitions, 1);
  jobs[0].resolve(recognized());
  const firstTranscript = (await stream.next()).value;
  assert.ok(firstTranscript?.type === 'transcript'); assert.equal(firstTranscript.timestampOrigin, 'receive-stream');
  f.frames.push(frame(pcm));
  const fourthWaiting = stream.next(); await f.tickRead();
  assert.equal((await fourthWaiting).value?.type, 'audio'); await until(() => jobs.length === 2);
  jobs[1].resolve({ ...recognized(), segments: [{ startMs: 10, endMs: 50, text: 'Fixture recognition.' }] });
  const secondTranscript = eventOf((await stream.next()).value, 'transcript');
  assert.equal(secondTranscript.startMs, 300); assert.equal(secondTranscript.durationMs, 100);
  assert.equal(secondTranscript.segments[0].startMs, 310); assert.equal(secondTranscript.segments[0].endMs, 350);
  await stream.return();
});

test('consumer mutation cannot change PCM already captured for local recognition', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = Buffer.alloc(1600, 17), second = Buffer.alloc(1600, 34), f = await fixture(t, { frames: [frame(first), frame(second)], transcribe: async () => recognized() });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 100 });
  eventOf((await stream.next()).value, 'audio').pcm.fill(0);
  const secondWaiting = stream.next(); await f.tickRead(); assert.equal((await secondWaiting).value?.type, 'audio');
  assert.equal((await stream.next()).value?.type, 'transcript');
  assert.deepEqual(f.recognitionInputs[0].pcm, Buffer.concat([first, second]));
  await stream.return();
});

test('short capture is recognized at the chunk deadline even when the remote source stops producing frames', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pcm = Buffer.alloc(32, 17), f = await fixture(t, { frames: [frame(pcm)], transcribe: async () => recognized() });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 100 });
  assert.equal((await stream.next()).value?.type, 'audio');
  assert.equal(f.counters.recognitions, 0);
  f.advance(100); const pending = stream.next(); await f.tickRead();
  const transcript = (await pending).value;
  assert.ok(transcript?.type === 'transcript'); assert.equal(transcript.durationMs, 1);
  assert.deepEqual(f.recognitionInputs[0].pcm, pcm);
  await stream.return();
});

test('recognizer failures are separate sanitized events, not discarded PCM or invented silence', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const error of [new TranscriptionError('TRANSCRIPTION_WORKER_FAILED'), new Error('private-recognizer-exception-secret')]) {
    const pcm = Buffer.alloc(32, 17), f = await fixture(t, { frames: [frame(pcm)], async transcribe() { throw error; } });
    await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 1 });
    assert.deepEqual(eventOf((await stream.next()).value, 'audio').pcm, pcm);
    const failed = (await stream.next()).value;
    assert.ok(failed?.type === 'error'); assert.equal(failed.error.code, error instanceof TranscriptionError ? error.code : 'AUDIO_RUNTIME_ERROR');
    assert.equal(JSON.stringify(failed).includes('private-recognizer-exception-secret'), false);
    await stream.return();
  }
});

test('iterator cancellation cancels recognition, discards queued frames, and withholds a late transcript', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { frames: [frame(Buffer.alloc(32)), frame(Buffer.alloc(32))], transcribe: () => job.promise });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 1 });
  await stream.next(); await until(() => f.counters.recognitions === 1); await f.tickRead();
  await stream.return(); job.resolve(recognized('stale-private-speech')); await flush();
  assert.equal((await stream.next()).done, true); assert.equal(f.counters.cancels, 1);
  assert.equal(f.service.state().connected, true);
});

test('disconnect withholds pending recognition and stale queued PCM without waiting for a recognizer result', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { frames: [frame(Buffer.alloc(32)), frame(Buffer.alloc(32))], transcribe: () => job.promise });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 1 });
  await stream.next(); await until(() => f.counters.recognitions === 1); await f.tickRead();
  assert.equal((await f.service.disconnect()).ok, true);
  job.resolve(recognized('stale-private-speech'));
  const cancelled = (await stream.next()).value;
  assert.ok(cancelled?.type === 'error'); assert.equal(cancelled.error.code, 'AUDIO_CANCELLED');
  assert.equal(JSON.stringify(cancelled).includes('stale-private-speech'), false);
  assert.equal((await stream.next()).done, true); assert.equal(f.counters.cancels, 1);
});

test('current receive-grant checks withhold backlog even before the monitor notices revocation', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { frames: [frame(Buffer.alloc(32)), frame(Buffer.alloc(32))], transcribe: () => job.promise });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 1 });
  await stream.next(); await until(() => f.counters.recognitions === 1); await f.tickRead();
  f.grant.receive = false; await f.save();
  const revoked = (await stream.next()).value;
  assert.ok(revoked?.type === 'error'); assert.equal(revoked.error.code, 'AUDIO_NOT_AUTHORIZED');
  job.resolve(recognized('stale-private-speech'));
  await until(() => f.service.state().connected === false);
  assert.equal((await stream.next()).done, true);
});

test('publication stop and stage revocation do not cancel receiving or its pending recognition', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { agentAudio: true, frames: [frame(Buffer.alloc(32))], transcribe: () => job.promise });
  await f.service.connect({ channel }); await f.service.publishAgent(generated());
  const stream = f.service.receive({ chunkDurationMs: 1 }); await stream.next(); await until(() => f.counters.recognitions === 1);
  await f.service.stopPublishing(); f.revokeStage();
  job.resolve(recognized()); const transcript = (await stream.next()).value;
  assert.ok(transcript?.type === 'transcript'); assert.equal(transcript.text, 'Fixture recognition.');
  assert.equal(f.counters.cancels, 0); assert.equal(f.service.state().connected, true);
  f.frames.push(frame(Buffer.alloc(32))); const next = stream.next(); await f.tickRead(); assert.equal((await next).value?.type, 'audio');
  await stream.return();
});

test('audio consumer backlog terminates at the 160000-byte bound rather than silently dropping audio', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { frames: Array.from({ length: 7 }, () => frame(Buffer.alloc(32000))), transcribe: () => job.promise });
  await f.service.connect({ channel }); const stream = f.service.receive(); await stream.next();
  for (let index = 0; index < 6; index++) await f.tickRead();
  await until(() => f.counters.cancels === 1);
  const overflow = (await stream.next()).value;
  assert.ok(overflow?.type === 'error'); assert.equal(overflow.error.code, 'AUDIO_RECEIVE_OVERFLOW');
  job.resolve(recognized('stale-private-speech'));
  assert.equal((await stream.next()).done, true);
  assert.equal(f.service.state().connected, true);
});

test('busy gap metadata cannot grow unbounded when a consumer stops reading small audio frames', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const job = deferred<TranscriptionResult>(), f = await fixture(t, { frames: Array.from({ length: 70 }, () => frame(Buffer.alloc(32))), transcribe: () => job.promise });
  await f.service.connect({ channel }); const stream = f.service.receive({ chunkDurationMs: 1 }); await stream.next();
  await until(() => f.counters.recognitions === 1);
  for (let index = 0; index < 65; index++) { if (f.counters.cancels) break; await f.tickRead(() => f.counters.cancels > 0); }
  await until(() => f.counters.cancels === 1);
  assert.equal(eventOf((await stream.next()).value, 'error').error?.code, 'AUDIO_RECEIVE_OVERFLOW');
  assert.equal((await stream.next()).done, true); job.resolve(recognized());
});

test('browser buffer loss and invalid overflow metadata are terminal instead of misleading continuous PCM', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const droppedDurationMs of [100, -1, Infinity, NaN]) {
    const f = await fixture(t, { frames: [frame(Buffer.alloc(32), { droppedDurationMs })] }); await f.service.connect({ channel });
    const stream = f.service.receive({ transcribe: false }), result = (await stream.next()).value;
    assert.ok(result?.type === 'error'); assert.equal(result.error.code, droppedDurationMs === 100 ? 'AUDIO_RECEIVE_OVERFLOW' : 'AUDIO_RECEIVE_INVALID');
    assert.equal((await stream.next()).done, true); await stream.return();
  }
});

test('receive input and PCM format boundaries fail without emitting misleading audio', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t); await f.service.connect({ channel });
  for (const args of [{ chunkDurationMs: 0 }, { chunkDurationMs: 5001 }, { chunkDurationMs: Infinity }, { transcribe: 'yes' }, { maxDurationMs: 5000 }]) {
    const stream = f.service.receive(args as ReceiveInput); // Deliberate malformed input verifies the runtime boundary despite static API types.
    assert.equal(eventOf((await stream.next()).value, 'error').error.code, 'INVALID_INPUT'); assert.equal((await stream.next()).done, true);
  }
  for (const invalid of [frame(Buffer.alloc(3)), frame(Buffer.alloc(32), { sampleRate: 48000 }), frame(Buffer.alloc(160002)), { ...frame(Buffer.alloc(32)), data: 'not-base64!' }]) {
    f.frames.push(invalid); const stream = f.service.receive({ transcribe: false });
    assert.equal(eventOf((await stream.next()).value, 'error').error?.code, 'AUDIO_RECEIVE_INVALID'); await stream.return();
  }
});

test('presence failure and control transport loss stop local media and clean remote membership', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { presenceFailure: { ok: false, status: null, data: null, error: actionableError('PRESENCE_FAILED', 'Fixture control-plane failure.') } });
  await f.service.connect({ channel }); t.mock.timers.tick(45000);
  await until(() => f.counters.leaves === 1);
  assert.equal(f.counters.pings, 1); assert.equal(f.service.state().connected, false);
  const lost = await fixture(t, { agentAudio: true }); await lost.service.connect({ channel }); await lost.service.publishAgent(generated());
  lost.loseControl(); await until(() => lost.counters.leaves === 1);
  assert.equal(lost.service.state().publishing, false); assert.equal(lost.service.state().lastTransportEvent, 'control-disconnected');
});

test('monitor revokes active publishing source while preserving receiving until receive itself is revoked', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel }); await f.service.publishAgent(generated());
  f.grant.agentAudio = false; await f.save(); t.mock.timers.tick(1000);
  await until(() => f.counters.stops === 1);
  assert.equal(f.service.state().connected, true); assert.equal(f.service.state().publishing, false);
  f.grant.receive = false; await f.save(); t.mock.timers.tick(1000);
  await until(() => f.counters.leaves === 1); assert.equal(f.service.state().connected, false);
});

test('a refused second source preserves the active publication until an explicit stop', async (t) => {
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  await f.service.publishMicrophone({ maxDurationMs: 30000 });
  const refused = await f.service.publishAgent(generated());
  assert.equal(refused.error?.code, 'AUDIO_BUSY');
  assert.equal(f.service.state().publishing, true);
  assert.equal(f.service.state().source, 'microphone');
  assert.equal(f.counters.agent, 0);
  assert.equal(f.counters.stops, 0);
  await f.service.stopPublishing();
  assert.equal((await f.service.publishAgent(generated())).ok, true);
});

test('unconfirmed local shutdown retains the OS-user lease until explicit cleanup succeeds', async (t) => {
  const options: FixtureOptions = { disconnectFailure: true }, f = await fixture(t, options);
  await f.service.connect({ channel }); await f.service.publishMicrophone({ maxDurationMs: 30000 });
  const disconnected = await f.service.disconnect();
  assert.equal(disconnected.error?.code, 'AUDIO_DISCONNECT_FAILED');
  assert.equal(disconnected.error?.details.context?.localAudioStopped, false);
  assert.equal((await f.service.connect({ channel })).error?.code, 'AUDIO_BUSY');
  const competing = await acquireLocalLease({ lockDir: join(f.directory, 'audio.lock') });
  assert.equal(competing.ok, false);
  assert.equal(competing.code, 'BUSY');
  options.disconnectFailure = false;
  assert.equal((await f.service.disconnect()).ok, true);
  const recovered = await acquireLocalLease({ lockDir: join(f.directory, 'audio.lock') });
  assert.equal(recovered.ok, true);
  if (recovered.ok) await recovered.lease.release();
});

const nativeSessionTest = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, {
  skip: process.platform === 'win32' || (['darwin', 'linux'].includes(process.platform) && process.env.CLUBHOUSE_TEST_OS_VAULT === '1')
    ? false : 'Synthetic protected-session fixtures require an available OS vault.',
}, fn);

async function nativeConnectionFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-audio-native-'));
  const sessionFile = join(directory, 'session.json'), policyFile = join(directory, 'audio-policy.json');
  const jar = new CookieJar();
  await jar.setCookie('fixture_auth=synthetic-session; Path=/; Secure; HttpOnly', BASE_URL);
  await jar.setCookie('csrftoken=synthetic-csrf; Path=/; Secure', BASE_URL);
  await saveSession(sessionFile, jar);
  await saveAudioPolicy({ version: 1, files: [], grants: [{ channel, expiresAt: Date.now() + 60000,
    privateOnly: true, receive: true, microphone: false, agentAudio: false, fileIds: [] }] }, policyFile);
  const limiter = createRateLimiter({ stateFile: join(directory, 'http-policy.json') });
  const calls: { id: string; start: number }[] = [], observedMe = deferred();
  let media: AudioMediaState = { connected: false, publishing: false, source: null, canPublish: false,
    remoteAudioUsers: [], permissionState: 'disconnected' };
  const service = await createAudioService({
    operations: compileContract(await loadSpecification()), sessionFile, policyFile,
    audioLockDir: join(directory, 'audio.lock'), rateLimiter: limiter,
    fetchImpl: async (url) => {
      const id = new URL(String(url)).pathname.split('/').pop()!;
      calls.push({ id, start: performance.now() });
      if (id === 'me') observedMe.resolve();
      const data = id === 'me' ? { user_profile: { user_id: 7 } }
        : id === 'join_channel' ? { channel, is_private: true, is_public_room: false, privacy_settings: { type: 'dm' },
          token: 'synthetic-rtc', pubnub_token: 'synthetic-control', users: [{ user_id: 7, is_speaker: true }] }
          : { success: true };
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    createRuntime: () => ({
      state: () => ({ ...media }),
      async connect() { media = { ...media, connected: true, permissionState: 'audience' }; },
      async disconnect() { media = { ...media, connected: false, publishing: false }; },
      async readFrames() { return emptyFrames; },
      async publishAgent() { throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED'); },
      async publishFile() { throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED'); },
      async publishMicrophone() { throw new AudioRuntimeError('AUDIO_PERMISSION_REQUIRED'); },
      async stopPublishing() {},
    }),
  });
  t.after(async () => {
    await service.close();
    try { await forgetProtectedSession(JSON.parse(await readFile(sessionFile, 'utf8'))); } catch {}
    await rm(directory, { recursive: true, force: true });
  });
  return { service, calls, observedMe, policyFile, limiter };
}

nativeSessionTest('native connect spaces its first join after protected identity and passes the real shared limiter', async (t) => {
  const f = await nativeConnectionFixture(t);
  assert.equal((await f.service.connect({ channel })).ok, true);
  assert.deepEqual(f.calls.map((call) => call.id), ['me', 'join_channel']);
  assert.ok(f.calls[1].start - f.calls[0].start >= 3000);
  assert.equal(f.service.state().membership, 'joined');
});

nativeSessionTest('closing during native identity spacing prevents join and completes pending connect', async (t) => {
  const f = await nativeConnectionFixture(t), connecting = f.service.connect({ channel });
  await f.observedMe.promise;
  assert.equal((await f.service.close()).ok, true);
  assert.equal((await connecting).error?.code, 'AUDIO_CANCELLED');
  assert.deepEqual(f.calls.map((call) => call.id), ['me']);
});

nativeSessionTest('native connect rechecks receiving authorization after first-attempt spacing', async (t) => {
  const f = await nativeConnectionFixture(t), connecting = f.service.connect({ channel });
  await f.observedMe.promise;
  await saveAudioPolicy({ version: 1, files: [], grants: [] }, f.policyFile);
  assert.equal((await connecting).error?.code, 'AUDIO_NOT_AUTHORIZED');
  assert.deepEqual(f.calls.map((call) => call.id), ['me']);
});

nativeSessionTest('native connect returns denied admission without queueing or retrying identity or join', async (t) => {
  const f = await nativeConnectionFixture(t), admitted = await f.limiter.acquire();
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  await admitted.lease.finish({ status: 200 });
  assert.equal((await f.service.connect({ channel })).error?.code, 'RATE_LIMITED');
  assert.deepEqual(f.calls, []);
});

// ---- Streaming agent publication ----
const streamInput = { sampleRate: 24000, maxDurationMs: 60000 };
const streamPcm = () => Uint8Array.of(1, 0, 2, 0);

test('an agent stream needs the agentAudio grant and stage, then accepts PCM writes and reports the buffer', async (t) => {
  const denied = await fixture(t); await denied.service.connect({ channel });
  const refused = await denied.service.publishAgentStream(streamInput);
  assert.equal(refused.error?.code, 'AUDIO_NOT_AUTHORIZED'); assert.equal(denied.counters.agent, 0);
  const audience = await fixture(t, { agentAudio: true, stage: false }); await audience.service.connect({ channel });
  assert.equal((await audience.service.publishAgentStream(streamInput)).error?.code, 'AUDIO_PERMISSION_REQUIRED'); assert.equal(audience.counters.agent, 0);

  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  assert.equal((await f.service.writeAgentAudio({ pcm: streamPcm() })).error?.code, 'AUDIO_STREAM_CLOSED');
  const started = await f.service.publishAgentStream({ ...streamInput, idleMs: 800 });
  assert.equal(started.ok, true); assert.equal(started.data?.source, 'agent'); assert.equal(started.data?.publishing, true);
  assert.deepEqual(f.streams, [{ sampleRate: 24000, maxDurationMs: 60000, idleMs: 800 }]);
  const pcm = streamPcm();
  const written = await f.service.writeAgentAudio({ pcm });
  assert.deepEqual(written.data, { bufferedMs: 4 / 48 });
  // The queued snapshot is independent of the caller's array.
  pcm.fill(9);
  assert.deepEqual([...f.streamed[0]], [1, 0, 2, 0]);
  assert.equal((await f.service.publishAgentStream(streamInput)).error?.code, 'AUDIO_BUSY');
  assert.equal((await f.service.publishAgent(generated())).error?.code, 'AUDIO_BUSY');
});

test('stream arguments are closed and bounded before any grant check or media action', async (t) => {
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  for (const args of [{}, { sampleRate: 24000 }, { sampleRate: 7999, maxDurationMs: 1000 }, { sampleRate: 48001, maxDurationMs: 1000 }, { sampleRate: 24000, maxDurationMs: 300001 },
    { sampleRate: 24000, maxDurationMs: 1000, idleMs: 100 }, { sampleRate: 24000, maxDurationMs: 1000, path: 'C:/secret.wav' }, null]) {
    const result = await f.service.publishAgentStream(args as never); // Deliberately invalid boundary fixtures.
    assert.equal(result.error?.code, 'INVALID_INPUT'); assert.equal(JSON.stringify(result).includes('secret'), false);
  }
  assert.equal(f.counters.agent, 0);
  assert.equal((await f.service.publishAgentStream({ sampleRate: 48000, maxDurationMs: 300000 })).ok, true);
  for (const args of [{}, { pcm: new Uint8Array(0) }, { pcm: Uint8Array.of(1) }, { pcm: Uint8Array.of(1, 2, 3) }, { pcm: new Uint8Array(480002) }, { pcm: [1, 0] }, { pcm: streamPcm(), url: 'x' }, null]) {
    assert.equal((await f.service.writeAgentAudio(args as never)).error?.code, 'INVALID_INPUT');
  }
  assert.equal(f.streamed.length, 0);
});

test('a write never reopens a stream that stopped, was replaced or lost its stage', async (t) => {
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  await f.service.publishAgentStream(streamInput);
  await f.service.stopPublishing();
  assert.equal((await f.service.writeAgentAudio({ pcm: streamPcm() })).error?.code, 'AUDIO_STREAM_CLOSED');
  // A clip that follows a stream is a different source; stream writes cannot reach it.
  await f.service.publishAgentStream(streamInput); await f.service.stopPublishing();
  assert.equal((await f.service.publishAgent(generated())).ok, true);
  assert.equal((await f.service.writeAgentAudio({ pcm: streamPcm() })).error?.code, 'AUDIO_STREAM_CLOSED');
  await f.service.stopPublishing();
  await f.service.publishAgentStream(streamInput);
  f.revokeStage();
  const afterRevocation = await f.service.writeAgentAudio({ pcm: streamPcm() });
  assert.equal(afterRevocation.error?.code, 'AUDIO_STREAM_CLOSED');
  assert.equal(f.streamed.length, 0);
});

test('revoking the agentAudio grant mid-stream stops publication on the next write', async (t) => {
  const f = await fixture(t, { agentAudio: true }); await f.service.connect({ channel });
  await f.service.publishAgentStream(streamInput);
  assert.equal((await f.service.writeAgentAudio({ pcm: streamPcm() })).ok, true);
  f.grant.agentAudio = false; await f.save();
  const stops = f.counters.stops;
  const refused = await f.service.writeAgentAudio({ pcm: streamPcm() });
  assert.equal(refused.error?.code, 'AUDIO_NOT_AUTHORIZED');
  assert.equal(f.counters.stops, stops + 1); assert.equal(f.service.state().publishing, false);
  assert.equal(f.streamed.length, 1);
  assert.equal((await f.service.writeAgentAudio({ pcm: streamPcm() })).error?.code, 'AUDIO_STREAM_CLOSED');
});

test('a runtime without streaming support fails closed before any publication', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-audio-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policyFile = join(directory, 'audio-policy.json');
  await saveAudioPolicy({ version: 1, files: [], grants: [{ channel, expiresAt: 61000, privateOnly: true, receive: true, microphone: false, agentAudio: true, fileIds: [] }] }, policyFile);
  let published = 0;
  const media: AudioMediaState = { connected: false, publishing: false, source: null, canPublish: true, permissionState: 'speaker', remoteAudioUsers: [] };
  const service = await createAudioService({ policyFile, audioLockDir: join(directory, 'audio.lock'), now: () => 1000,
    createApiClient: ({ onPrivateResult }) => ({ async call(name) {
      if (name === 'me') return { ok: true, status: 200, data: { success: true, user_profile: { user_id: 7 } }, error: null };
      if (name === 'join_channel') await onPrivateResult?.(name, { channel, is_private: true, is_public_room: false, privacy_settings: { type: 'dm' }, token: 'fixture-rtc-secret', pubnub_token: 'fixture-control-secret', users: [{ user_id: 7, is_speaker: true }] });
      return { ok: true, status: 200, data: { success: true }, error: null };
    } }),
    createRuntime: () => ({ state: () => ({ ...media }), async connect() { media.connected = true; }, async disconnect() { media.connected = false; },
      async stopPublishing() {}, async publishMicrophone() { published++; }, async publishFile() { published++; }, async publishAgent() { published++; }, async readFrames() { return emptyFrames; } }) });
  t.after(() => service.close());
  assert.equal((await service.connect({ channel })).ok, true);
  const result = await service.publishAgentStream(streamInput);
  assert.equal(result.error?.code, 'AUDIO_PUBLISH_FAILED'); assert.equal(result.error?.details.runtimeDiagnostics?.reason, 'not-supported');
  assert.equal(published, 0);
});
