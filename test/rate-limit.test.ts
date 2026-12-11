import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { RateLimiter, RateAcquireOptions, RateFinishOptions } from '../src/rate-limit.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLocalLease, createRateLimiter } from '../src/rate-limit.js';

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
interface WorkerMessage { ok: boolean; code: string | undefined; retryAfterMs: number | null | undefined }
function workerMessage(value: unknown): WorkerMessage {
  assert.ok(isRecord(value));
  assert.equal(typeof value.ok, 'boolean');
  assert.ok(value.code === undefined || typeof value.code === 'string');
  assert.ok(value.retryAfterMs === undefined || value.retryAfterMs === null || typeof value.retryAfterMs === 'number');
  return { ok: value.ok as boolean, code: value.code as string | undefined, retryAfterMs: value.retryAfterMs as number | null | undefined };
}

const START = Date.UTC(2030, 0, 1);
const moduleUrl = new URL('../src/rate-limit.js', import.meta.url).href;
const workerSource = `
  const { createRateLimiter } = await import(process.argv[1]);
  const limiter = createRateLimiter({ stateFile: process.argv[2], now: () => Number(process.argv[3]) });
  const result = await limiter.acquire();
  process.send({ ok: result.ok, code: result.code, retryAfterMs: result.retryAfterMs });
  if (result.ok) {
    process.once('message', async (options) => {
      const finished = await result.lease.finish(options);
      process.send(finished, () => process.disconnect());
    });
  } else {
    process.disconnect();
  }
`;

async function fixture(t: TestContext, policy?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-ai-http-policy-'));
  const children: (ChildProcess & { exited: Promise<unknown[]> })[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await child.exited;
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  const stateFile = join(directory, 'http-policy.json');
  let time = START;
  const limiter = createRateLimiter({ stateFile, now: () => time, policy });
  return {
    directory, stateFile, limiter,
    setTime(value: number) { time = value; },
    other(overrides = policy) { return createRateLimiter({ stateFile, now: () => time, policy: overrides }); },
    async worker(value = time) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerSource, moduleUrl, stateFile, String(value)], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
      const exited = once(child, 'exit') as Promise<unknown[]>;
      const worker = Object.assign(child, { exited });
      children.push(worker);
      const [message]: unknown[] = await once(child, 'message');
      const result = workerMessage(message);
      return {
        child: worker, result,
        async finish(options: RateFinishOptions = {}) {
          const response = once(child, 'message');
          child.send(options);
          const [finished]: unknown[] = await response;
          await worker.exited;
          return workerMessage(finished);
        },
        async kill() {
          child.kill();
          await worker.exited;
        },
      };
    },
  };
}

async function request(limiter: RateLimiter, options?: RateAcquireOptions, finish: RateFinishOptions = {}) {
  const acquired = await limiter.acquire(options);
  assert.equal(acquired.ok, true, acquired.code);
  assert.ok(acquired.ok);
  assert.equal((await acquired.lease.finish(finish)).ok, true);
  return acquired;
}

async function limited(limiter: RateLimiter, delay: number, options?: RateAcquireOptions) {
  const result = await limiter.acquire(options);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.code, 'RATE_LIMITED');
  assert.equal(result.retryAfterMs, delay);
  return result;
}

test('shared objects hold one lease through consumption and enforce exact start spacing after failed reads', async (t) => {
  const f = await fixture(t);
  const first = await f.limiter.acquire();
  assert.equal(first.ok, true);
  f.setTime(START + 2999);
  assert.equal((await f.other().acquire()).code, 'BUSY');
  assert.equal((await first.lease.finish({ status: null })).ok, true);
  await limited(f.other(), 1);
  f.setTime(START + 3000);
  await request(f.other());
  f.setTime(START + 5999);
  await limited(f.limiter, 1);
  f.setTime(START + 6000);
  await request(f.limiter);
});

test('rolling minute budget expires at the exact boundary, not a fixed clock bucket', async (t) => {
  const f = await fixture(t, { maxRequestsPerMinute: 2 });
  await request(f.limiter);
  f.setTime(START + 3000);
  await request(f.limiter);
  f.setTime(START + 6000);
  await limited(f.other(), 54000);
  f.setTime(START + 59999);
  await limited(f.other(), 1);
  f.setTime(START + 60000);
  await request(f.other());
  f.setTime(START + 62999);
  await limited(f.limiter, 1);
  f.setTime(START + 63000);
  await request(f.limiter);
});

test('rolling hourly budget and a stricter policy over existing history cannot reset attempts', async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 3; index++) {
    f.setTime(START + index * 3000);
    await request(f.limiter);
  }
  const tightened = f.other({ maxRequestsPerHour: 2 });
  f.setTime(START + 3_600_000);
  await limited(tightened, 3000);
  f.setTime(START + 3_602_999);
  await limited(tightened, 1);
  f.setTime(START + 3_603_000);
  await request(tightened);
});

test('spacing longer than the retained rolling hour still honors the last start', async (t) => {
  const interval = 3_605_000;
  const f = await fixture(t, { minStartIntervalMs: interval });
  await request(f.limiter);
  f.setTime(START + interval - 1);
  await limited(f.other(), 1);
  f.setTime(START + interval);
  await request(f.other());
});

test('write pacing is separate from read pacing and survives limiter recreation', async (t) => {
  const f = await fixture(t);
  await request(f.limiter, { write: true });
  f.setTime(START + 3000);
  await request(f.other());
  f.setTime(START + 9999);
  await limited(f.other(), 1, { write: true });
  f.setTime(START + 10000);
  await request(f.other(), { write: true });
  f.setTime(START + 13000);
  await request(f.limiter);
  f.setTime(START + 19999);
  await limited(f.limiter, 1, { write: true });
  f.setTime(START + 20000);
  await request(f.limiter, { write: true });
});

test('policy overrides can only tighten production limits and invalid options never authorize requests', async (t) => {
  const f = await fixture(t);
  for (const policy of [
    { minStartIntervalMs: 2999 }, { minWriteIntervalMs: 9999 },
    { maxRequestsPerMinute: 21 }, { maxRequestsPerHour: 301 },
    { maxRequestsPerMinute: 0 }, { maxRequestsPerHour: 1.5 },
    { minStartIntervalMs: NaN }, { minWriteIntervalMs: Infinity },
    { origin: 'another-origin' }, [], null,
  ]) {
    const result = await createRateLimiter({ stateFile: f.stateFile, policy }).acquire();
    assert.equal(result.code, 'RATE_POLICY_INVALID');
  }
  assert.equal((await f.limiter.acquire({ write: 'yes' as never /* Deliberately invalid caller input exercises runtime validation. */ })).code, 'RATE_POLICY_INVALID');
  await request(f.other({ maxRequestsPerMinute: 1, maxRequestsPerHour: 1, minWriteIntervalMs: 11000, minStartIntervalMs: 4000 }));
  f.setTime(START + 5000);
  await limited(f.other({ maxRequestsPerHour: 1 }), 3_595_000);
});

test('429 numeric and HTTP-date Retry-After persist across objects and honor exact cooldown expiry', async (t) => {
  const f = await fixture(t);
  await request(f.limiter, undefined, { status: 429, retryAfter: '120' });
  f.setTime(START + 119999);
  await limited(f.other(), 1);
  f.setTime(START + 120000);
  await request(f.other(), undefined, { status: 429, retryAfter: new Date(START + 210000).toUTCString() });
  f.setTime(START + 209999);
  await limited(f.limiter, 1);
  f.setTime(START + 210000);
  await request(f.limiter, undefined, { status: 200 });
});

test('503 honors numeric and HTTP-date Retry-After but does not invent a cooldown for malformed headers', async (t) => {
  const f = await fixture(t);
  await request(f.limiter, undefined, { status: 503, retryAfter: '90' });
  f.setTime(START + 89999);
  await limited(f.other(), 1);
  f.setTime(START + 90000);
  await request(f.other(), undefined, { status: 503, retryAfter: new Date(START + 150000).toUTCString() });
  f.setTime(START + 149999);
  await limited(f.limiter, 1);
  f.setTime(START + 150000);
  await request(f.limiter, undefined, { status: 503, retryAfter: 'not-an-http-date' });
  f.setTime(START + 153000);
  await request(f.other());
});

test('malformed 429 Retry-After is private and falls back to a capped exponential cooldown', async (t) => {
  const f = await fixture(t);
  let time = START;
  const delays = [60000, 120000, 240000, 480000, 900000, 900000];
  for (const [index, delay] of delays.entries()) {
    await request(f.other(), undefined, { status: 429, retryAfter: index === 0 ? 'private-unusable-header' : null });
    time += delay;
    f.setTime(time - 1);
    const result = await limited(f.limiter, 1);
    assert.equal(result.message.includes('private-unusable-header'), false);
    f.setTime(time);
  }
  await request(f.limiter, undefined, { status: 200 });
  f.setTime(time + 3000);
  await request(f.other(), undefined, { status: 429, retryAfter: '-1' });
  f.setTime(time + 62999);
  await limited(f.limiter, 1);
  f.setTime(time + 63000);
  await request(f.limiter);
});

test('valid long Retry-After is never truncated to the fallback cap and double finish cannot undo it', async (t) => {
  const f = await fixture(t);
  const acquired = await f.limiter.acquire();
  assert.ok(acquired.ok);
  const first = acquired.lease.finish({ status: 429, retryAfter: '3600' });
  const second = acquired.lease.finish({ status: 200 });
  assert.equal(first, second);
  assert.equal((await first).ok, true);
  f.setTime(START + 3_599_999);
  await limited(f.other(), 1);
  f.setTime(START + 3_600_000);
  await request(f.other(), undefined, { status: 200 });
  const stored: unknown = JSON.parse(await readFile(f.stateFile, 'utf8'));
  assert.ok(isRecord(stored));
  assert.equal(stored.cooldownUntil, START + 3_600_000);
  assert.equal(stored.consecutive429, 0);
});

test('short numeric Retry-After is usable while zero, overflow, fractional, expired, and ambiguous values use fallback', async (t) => {
  for (const retryAfter of ['0', '99999999999999999999999999', '1.5', '12', new Date(START - 60000).toUTCString(), 'Jan 2 2030', 'Sat, 30 Feb 2030 00:00:00 GMT', 'Wed, 01 Jan 2030 00:02:00 GMT', 'x'.repeat(129)]) {
    const directory = await mkdtemp(join(tmpdir(), 'clubhouse-ai-retry-after-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const stateFile = join(directory, 'policy.json');
    let time = START;
    const limiter = createRateLimiter({ stateFile, now: () => time });
    await request(limiter, undefined, { status: 429, retryAfter });
    time += retryAfter === '12' ? 11999 : 59999;
    await limited(limiter, 1);
  }
});

test('obsolete HTTP-date forms are interpreted in GMT, including asctime without a timezone suffix', async (t) => {
  for (const retryAfter of ['Tuesday, 01-Jan-30 00:02:00 GMT', 'Tue Jan  1 00:02:00 2030']) {
    const directory = await mkdtemp(join(tmpdir(), 'clubhouse-ai-http-date-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const stateFile = join(directory, 'policy.json');
    let time = START;
    const limiter = createRateLimiter({ stateFile, now: () => time });
    await request(limiter, undefined, { status: 429, retryAfter });
    time = START + 119999;
    await limited(limiter, 1);
    time = START + 120000;
    await request(limiter);
  }
});

test('clock rollback cannot reset pacing, quotas, or a persisted cooldown', async (t) => {
  const f = await fixture(t, { maxRequestsPerHour: 1 });
  await request(f.limiter, undefined, { status: 429, retryAfter: '120' });
  f.setTime(START - 10000);
  assert.equal((await f.other().acquire()).code, 'RATE_LIMITED');
  f.setTime(START + 3_599_999);
  await limited(f.other(), 1);
  f.setTime(START + 3_600_000);
  await request(f.other());
  f.setTime(START + 1000);
  assert.equal((await f.limiter.acquire()).code, 'RATE_LIMITED');
});

test('rollback cannot admit a request after logical spacing and cooldown have already elapsed', async (t) => {
  for (const finish of [{ status: 200 }, { status: 503, retryAfter: new Date(START + 5000).toUTCString() }]) {
    const f = await fixture(t);
    const acquired = await f.limiter.acquire();
    assert.ok(acquired.ok);
    f.setTime(START + 6000);
    assert.equal((await acquired.lease.finish(finish)).ok, true);
    f.setTime(START + 1000);
    await limited(f.other(), 5000);
    f.setTime(START + 5999);
    await limited(f.limiter, 1);
    f.setTime(START + 6000);
    await request(f.other());
  }
});

test('spawned processes cannot double dispatch, and live ownership is never stolen because it is old', async (t) => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([f.worker(), f.worker()]);
  const winner = first.result.ok ? first : second;
  const loser = first.result.ok ? second : first;
  assert.equal(Number(first.result.ok) + Number(second.result.ok), 1);
  assert.ok(loser.result.code && ['BUSY', 'RATE_POLICY_INVALID'].includes(loser.result.code));
  await loser.child.exited;
  f.setTime(START + 365 * 24 * 3_600_000);
  assert.equal((await f.other().acquire()).code, 'BUSY');
  const third = await f.worker(START + 365 * 24 * 3_600_000);
  assert.equal(third.result.code, 'BUSY');
  await third.child.exited;
  assert.equal((await winner.finish({ status: 200 })).ok, true);
});

test('cooldown survives worker exit and new process and object acquisition', async (t) => {
  const f = await fixture(t);
  const first = await f.worker();
  assert.equal(first.result.ok, true);
  assert.equal((await first.finish({ status: 429, retryAfter: '120' })).ok, true);
  const blocked = await f.worker(START + 119999);
  assert.equal(blocked.result.code, 'RATE_LIMITED');
  assert.equal(blocked.result.retryAfterMs, 1);
  await blocked.child.exited;
  const ready = await f.worker(START + 120000);
  assert.equal(ready.result.ok, true);
  assert.equal((await ready.finish({ status: 200 })).ok, true);
  f.setTime(START + 122999);
  await limited(f.other(), 1);
  f.setTime(START + 123000);
  await request(f.other());
});

test('dead-PID recovery retains the dispatched attempt budget', async (t) => {
  const f = await fixture(t);
  const worker = await f.worker();
  assert.equal(worker.result.ok, true);
  await worker.kill();
  f.setTime(START + 2999);
  await limited(f.other(), 1);
  f.setTime(START + 3000);
  await request(f.other());
});

test('unknown, corrupt, oversized, and inconsistent state fail closed without replacing the evidence', async (t) => {
  const f = await fixture(t);
  await request(f.limiter);
  const valid: unknown = JSON.parse(await readFile(f.stateFile, 'utf8'));
  assert.ok(isRecord(valid));
  const variants = [
    '{truncated',
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, unknown: true }),
    JSON.stringify({ ...valid, starts: Array.from({ length: 301 }, (_, index) => START + index), clock: START + 300, lastStart: START + 300 }),
    JSON.stringify({ ...valid, starts: [START, START] }),
    JSON.stringify({ ...valid, starts: [] }),
    JSON.stringify({ ...valid, starts: [START + 1] }),
    JSON.stringify({ ...valid, lastWrite: START + 1 }),
    ' '.repeat(16 * 1024 + 1),
  ];
  f.setTime(START + 3_600_000);
  for (const source of variants) {
    await writeFile(f.stateFile, source);
    const result = await f.other().acquire();
    assert.equal(result.code, 'RATE_POLICY_INVALID');
    assert.equal(await readFile(f.stateFile, 'utf8'), source);
  }
});

test('missing and incomplete owner records require manual recovery, never speculative deletion', async (t) => {
  const f = await fixture(t);
  const lockPath = `${f.stateFile}.lock`;
  await mkdir(lockPath);
  for (const owner of [null, '{truncated', JSON.stringify({ version: 1, pid: process.pid }), JSON.stringify({ version: 2, pid: process.pid, token: 'invalid' })]) {
    if (owner !== null) await writeFile(join(lockPath, 'owner.json'), owner);
    const result = await f.limiter.acquire();
    assert.equal(result.code, 'RATE_POLICY_INVALID');
    if (owner !== null) assert.equal(await readFile(join(lockPath, 'owner.json'), 'utf8'), owner);
  }
});

test('a stale or double-finishing owner cannot delete or update a replacement lease', async (t) => {
  const f = await fixture(t);
  const stale = await f.limiter.acquire();
  await rename(`${f.stateFile}.lock`, join(f.directory, 'displaced-lock'));
  f.setTime(START + 3000);
  const replacement = await f.other().acquire();
  assert.equal(replacement.ok, true);
  assert.ok(stale.ok);
  const failure = await stale.lease.finish({ status: 429, retryAfter: '180' });
  assert.equal(failure.code, 'RATE_POLICY_INVALID');
  assert.deepEqual(await stale.lease.finish(), failure);
  assert.equal((await f.limiter.acquire()).code, 'BUSY');
  assert.equal((await replacement.lease.finish({ status: 200 })).ok, true);
  f.setTime(START + 5999);
  await limited(f.limiter, 1);
  f.setTime(START + 6000);
  await request(f.limiter);
});

test('filesystem failures are sanitized and failed outcome persistence leaves a fail-closed ownership barrier', async (t) => {
  const f = await fixture(t);
  const parent = join(f.directory, 'private-filesystem-name');
  await writeFile(parent, 'not a directory');
  const result = await createRateLimiter({ stateFile: join(parent, 'policy.json') }).acquire();
  assert.equal(result.code, 'RATE_POLICY_INVALID');
  assert.ok(!result.ok);
  assert.equal(result.message.includes('private-filesystem-name'), false);
  assert.equal(Object.hasOwn(result, 'cause'), false);

  const acquired = await f.limiter.acquire();
  assert.ok(acquired.ok);
  const previous = await readFile(f.stateFile, 'utf8');
  await unlink(f.stateFile);
  await mkdir(f.stateFile);
  assert.equal((await acquired.lease.finish({ status: 429, retryAfter: '120' })).code, 'RATE_POLICY_INVALID');
  await rm(f.stateFile, { recursive: true });
  await writeFile(f.stateFile, previous);
  f.setTime(START + 3000);
  assert.equal((await f.other().acquire()).code, 'RATE_POLICY_INVALID');
});

test('reusable local leases are independent of HTTP pacing and release idempotently', async (t) => {
  const f = await fixture(t);
  const lockDir = join(f.directory, 'audio-connection.lock');
  const first = await acquireLocalLease({ lockDir });
  assert.equal(first.ok, true);
  await request(f.limiter);
  assert.equal((await acquireLocalLease({ lockDir })).code, 'BUSY');
  const released = first.lease.release();
  assert.equal(first.lease.release(), released);
  assert.equal((await released).ok, true);
  const replacement = await acquireLocalLease({ lockDir });
  assert.equal(replacement.ok, true);
  assert.equal((await first.lease.release()).ok, true);
  assert.equal((await acquireLocalLease({ lockDir })).code, 'BUSY');
  assert.equal((await replacement.lease.release()).ok, true);
});

test('reusable local lease release fails closed on ownership loss without deleting its replacement', async (t) => {
  const f = await fixture(t);
  const lockDir = join(f.directory, 'audio-connection.lock');
  const stale = await acquireLocalLease({ lockDir });
  assert.equal(stale.ok, true);
  await rename(lockDir, join(f.directory, 'displaced-audio-lock'));
  const replacement = await acquireLocalLease({ lockDir });
  assert.equal(replacement.ok, true);
  const released = stale.lease.release();
  assert.equal(stale.lease.release(), released);
  assert.equal((await released).code, 'RATE_POLICY_INVALID');
  assert.equal((await acquireLocalLease({ lockDir })).code, 'BUSY');
  assert.equal((await replacement.lease.release()).ok, true);
});
