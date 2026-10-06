import test from 'node:test';
import type { TestContext } from 'node:test';
import { LocalError } from '../src/session.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRateLimiter } from '../src/rate-limit.js';
import { verifyBrowserIdentity } from '../src/login-verification.js';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-login-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 1000;
  return { limiter: () => createRateLimiter({ stateFile: join(directory, 'http-policy.json'), now: () => clock }), advance: (ms: number) => { clock += ms; } };
}

test('login non-JSON429 shares cooldown with other clients and does not repeat verification', async (t) => {
  const f = await fixture(t);
  let dispatches = 0, disposed = 0;
  const context = { request: { async post() {
    dispatches++;
    return { status: () => 429, headers: () => ({ 'content-type': 'text/html', 'retry-after': '90' }), async dispose() { disposed++; } };
  } } };
  const verify = () => verifyBrowserIdentity(context, { csrf: 'fixture-csrf-secret', deadline: Date.now() + 5000, rateLimiter: f.limiter() });
  await assert.rejects(verify(), (error: unknown) => error instanceof LocalError && error.code === 'UPSTREAM_RATE_LIMITED');
  f.advance(89999);
  await assert.rejects(verify(), (error: unknown) => error instanceof LocalError && error.code === 'RATE_LIMITED');
  assert.equal(dispatches, 1);
  assert.equal(disposed, 1);
});

test('login network failure releases ownership, conceals private details and never retries', async (t) => {
  const f = await fixture(t);
  let dispatches = 0;
  const context = { request: { async post() { dispatches++; throw new Error('fixture-csrf-secret private-network-details'); } } };
  await assert.rejects(verifyBrowserIdentity(context, { csrf: 'fixture-csrf-secret', deadline: Date.now() + 5000, rateLimiter: f.limiter() }), (error: unknown) => {
    assert.ok(error instanceof LocalError);
    assert.equal(error.code, 'LOGIN_VERIFICATION_FAILED');
    assert.equal(error.message.includes('fixture-csrf-secret'), false);
    assert.equal(error.message.includes('private-network-details'), false);
    return true;
  });
  assert.equal(dispatches, 1);
  f.advance(3000);
  const next = await f.limiter().acquire();
  assert.equal(next.ok, true);
  await next.lease.finish();
});

test('login503 Retry-After survives error-body rejection and process-local objects', async (t) => {
  const f = await fixture(t);
  const context = { request: { async post() { return { status: () => 503, headers: () => ({ 'content-type': 'text/html', 'retry-after': '120' }), ok: () => false, async dispose() {} }; } } };
  await assert.rejects(verifyBrowserIdentity(context, { csrf: 'fixture', deadline: Date.now() + 5000, rateLimiter: f.limiter() }), (error: unknown) => error instanceof LocalError && error.code === 'LOGIN_VERIFICATION_FAILED');
  f.advance(119999);
  const blocked = await f.limiter().acquire();
  assert.equal(blocked.code, 'RATE_LIMITED');
  assert.equal(blocked.retryAfterMs, 1);
});
