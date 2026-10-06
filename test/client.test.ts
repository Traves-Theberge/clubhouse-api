import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { createClient, redact } from '../src/client.js';
import type { ClientOptions } from '../src/client.js';
import { BASE_URL, compileContract, OUTPUT_SCHEMA } from '../src/contract.js';
import type { JsonSchema, OpenApiOperation } from '../src/contract.js';
import { isJsonObject } from '../src/api-types.js';
import { browserCookiesToJar, loadSession, resolveSessionFile, saveSession } from '../src/session.js';
import { forgetProtectedSession } from '../src/protection.js';
import { createRateLimiter } from '../src/rate-limit.js';
import { Ajv2020 } from 'ajv/dist/2020.js';

const sessionTest = (name: string, fn: (t: TestContext) => void | Promise<void>) => test(name, {
  skip: process.platform === 'win32' || (['darwin', 'linux'].includes(process.platform) && process.env.CLUBHOUSE_TEST_OS_VAULT === '1') ? false : 'Native vault tests require CLUBHOUSE_TEST_OS_VAULT=1 and an unlocked OS vault.',
}, fn);

function operation(id: string, { readOnly = true, expose = true, properties = {}, required = [] }: { readOnly?: boolean; expose?: boolean; properties?: Record<string, JsonSchema>; required?: string[] } = {}) {
  return {
    operationId: id, summary: 'Read a protected object', description: 'Use to inspect protected upstream state.',
    'x-ai': { expose, readOnly, destructive: !readOnly, idempotent: readOnly, labels: ['account'], prerequisites: ['Local browser login'], evidence: 'client-derived' as const },
    requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) } } } },
    responses: { '200': { description: 'Unverified success' } },
  };
}

function fixtureSpec() {
  return {
    openapi: '3.1.0', servers: [{ url: BASE_URL }], paths: {
      '/web_api/me': { post: operation('me') },
      '/web_api/update_name': { post: operation('update_name', { readOnly: false, properties: { name: { type: 'string', minLength: 1 } }, required: ['name'] }) },
      '/web_api/login': { post: operation('login_local', { expose: false }) },
      '/web_api/messages': { get: {
        ...operation('messages'), requestBody: undefined,
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 100 } },
          { name: 'include_read', in: 'query', schema: { type: 'boolean' } },
        ],
      } },
    },
  };
}

async function sessionFixture(t: TestContext, { populate = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-ai-test-'));
  t.after(async () => {
    try { await forgetProtectedSession(JSON.parse(await readFile(join(directory, 'session.json'), 'utf8'))); } catch {}
    await rm(directory, { recursive: true, force: true });
  });
  const sessionFile = join(directory, 'session.json');
  const jar = new CookieJar();
  if (populate) {
    await jar.setCookie('arbitrary_auth_name=original-session-secret; Path=/; Secure; HttpOnly', BASE_URL);
    await jar.setCookie('csrftoken=original-csrf-secret; Path=/; Secure', BASE_URL);
    await saveSession(sessionFile, jar);
  }
  let time = 1_000;
  return {
    sessionFile, jar,
    client: (options: ClientOptions = {}) => createClient({
      spec: fixtureSpec(), sessionFile, now: () => time,
      rateLimiter: createRateLimiter({ stateFile: join(directory, 'http-policy.json'), now: () => time }),
      ...options,
    }),
    advance: (milliseconds = 3000) => { time += milliseconds; },
  };
}

function jsonResponse(value: unknown, init: { headers?: Record<string, string>; status?: number } = {}) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', ...init.headers }, status: init.status ?? 200 });
}

const validatesEnvelope = new Ajv2020({ strict: false }).compile(OUTPUT_SCHEMA);
function validEnvelope(envelope: unknown) {
  assert.equal(validatesEnvelope(envelope), true, JSON.stringify(validatesEnvelope.errors));
}

sessionTest('strict arguments and write policy prevent remote side effects before dispatch', async (t) => {
  const fixture = await sessionFixture(t);
  let dispatches = 0;
  const client = fixture.client({ fetchImpl: async () => { dispatches++; return jsonResponse({}); } });
  const unexpected = await client.call('me', { cookie: 'must-not-send' });
  assert.equal(unexpected.error!.code, 'INVALID_INPUT');
  assert.equal(JSON.stringify(unexpected).includes('must-not-send'), false);
  assert.equal((await client.call('messages', { limit: '4' })).error!.code, 'INVALID_INPUT');
  assert.equal((await client.call('messages', { limit: 101 })).error!.code, 'INVALID_INPUT');
  assert.equal((await client.call('update_name', { name: 'New name' })).error!.code, 'WRITES_DISABLED');
  assert.equal((await client.call('login_local')).error!.code, 'UNKNOWN_TOOL');
  const unknown = await client.call('private-unrecognized-tool-value');
  assert.equal(unknown.error!.code, 'UNKNOWN_TOOL');
  assert.equal(JSON.stringify(unknown).includes('private-unrecognized-tool-value'), false);
  assert.equal(dispatches, 0);
  validEnvelope(unexpected);
});

test('missing and malformed local sessions produce actionable errors without leaking stored bytes', async (t) => {
  const fixture = await sessionFixture(t, { populate: false });
  const client = fixture.client({ fetchImpl: () => assert.fail('No network without a valid session') });
  assert.equal((await client.call('me')).error!.code, 'SESSION_MISSING');
  fixture.advance();
  await writeFile(fixture.sessionFile, '{"secret":"private-malformed-data"');
  const bad = await client.call('me');
  assert.equal(bad.error!.code, 'SESSION_INVALID');
  assert.equal(JSON.stringify(bad).includes('private-malformed-data'), false);
  validEnvelope(bad);
});

sessionTest('redirects are rejected without dispatching to their target', async (t) => {
  const fixture = await sessionFixture(t);
  const calls: { url: string; redirect: RequestRedirect }[] = [];
  const client = fixture.client({ fetchImpl: async (url, init) => {
    calls.push({ url, redirect: init.redirect });
    return new Response(null, { status: 302, headers: { location: 'https://attacker.invalid/collect' } });
  } });
  const result = await client.call('me');
  assert.equal(result.error!.code, 'REDIRECT_BLOCKED');
  assert.equal(result.status, 302);
  assert.deepEqual(calls, [{ url: `${BASE_URL}/web_api/me`, redirect: 'manual' }]);
  assert.equal(JSON.stringify(result).includes('attacker.invalid'), false);
});

sessionTest('streaming response limit refuses partial success even without Content-Length', async (t) => {
  const fixture = await sessionFixture(t);
  const client = fixture.client({ maxResponseBytes: 24, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"message":"'));
      controller.enqueue(new TextEncoder().encode('x'.repeat(100)));
      controller.close();
    },
  }), { headers: { 'content-type': 'application/json' } }) });
  const result = await client.call('me');
  assert.equal(result.error!.code, 'RESPONSE_TOO_LARGE');
  assert.equal(result.data, null);
  assert.equal(result.ok, false);
  validEnvelope(result);
});

sessionTest('cookie rotation persists and the next call reloads local storage; secret output is redacted', async (t) => {
  const fixture = await sessionFixture(t);
  let calls = 0;
  const client = fixture.client({ fetchImpl: async (_url, init) => {
    calls++;
    if (calls === 1) {
      assert.match(init.headers.Cookie, /arbitrary_auth_name=original-session-secret/);
      assert.equal(init.headers['X-CSRFToken'], 'original-csrf-secret');
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'arbitrary_auth_name=rotated-session-secret; Path=/; Secure; HttpOnly');
      headers.append('set-cookie', 'csrftoken=rotated-csrf-secret; Path=/; Secure');
      return new Response(JSON.stringify({ user: { name: 'Ada', access_token: 'upstream-token' }, message: 'original-session-secret / rotated-session-secret', cookies: ['hidden'] }), { headers });
    }
    assert.match(init.headers.Cookie, /arbitrary_auth_name=rotated-session-secret/);
    assert.equal(init.headers['X-CSRFToken'], 'rotated-csrf-secret');
    return jsonResponse({ user: { name: 'Ada' } });
  } });
  const result = await client.call('me');
  assert.equal(result.ok, true);
  assert.ok(isJsonObject(result.data));
  assert.deepEqual(result.data.user, { name: 'Ada', access_token: '[REDACTED]' });
  assert.equal(result.data.message, '[REDACTED] / [REDACTED]');
  assert.equal(result.data.cookies, '[REDACTED]');
  assert.equal(JSON.stringify(result).includes('upstream-token'), false);
  const stored = await readFile(fixture.sessionFile, 'utf8');
  assert.equal(stored.includes('original-session-secret'), false);
  assert.equal(stored.includes('rotated-session-secret'), false);
  assert.equal(stored.includes('rotated-csrf-secret'), false);
  const persisted = await loadSession(fixture.sessionFile);
  assert.match(await persisted.getCookieString(BASE_URL), /arbitrary_auth_name=rotated-session-secret/);
  fixture.advance();
  assert.equal((await client.call('me')).ok, true);
  const replacement = new CookieJar();
  await replacement.setCookie('csrftoken=only-csrf; Path=/; Secure', BASE_URL);
  await saveSession(fixture.sessionFile, replacement);
  fixture.advance();
  const independent = fixture.client({ fetchImpl: async (_url, init) => {
    assert.equal(init.headers.Cookie, 'csrftoken=only-csrf');
    return jsonResponse({ detail: 'Authentication credentials were not provided.' }, { status: 403 });
  } });
  assert.equal((await independent.call('me')).error!.code, 'AUTHENTICATION_REQUIRED');
  validEnvelope(result);
});

sessionTest('one in-flight call per session plus request spacing prevents races without queuing or retry', async (t) => {
  const fixture = await sessionFixture(t);
  let release!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const remote = new Promise<Response>((resolve) => { release = resolve; });
  let dispatches = 0;
  const client = fixture.client({ fetchImpl: async () => { dispatches++; entered(); return remote; } });
  const first = client.call('me');
  await started;
  assert.equal((await fixture.client().call('me')).error!.code, 'BUSY');
  release(jsonResponse({ name: 'Ada' }));
  assert.equal((await first).ok, true);
  assert.equal((await client.call('me')).error!.code, 'RATE_LIMITED');
  assert.equal(dispatches, 1);
  fixture.advance();
  const next = fixture.client({ fetchImpl: async () => { dispatches++; return jsonResponse({ name: 'Ada' }); } });
  assert.equal((await next.call('me')).ok, true);
  assert.equal(dispatches, 2);
});

sessionTest('expired, wrong-path, and deleted cookies cannot authorize another request', async (t) => {
  const fixture = await sessionFixture(t, { populate: false });
  await fixture.jar.setCookie('elsewhere=path-secret; Path=/not_web_api; Secure', BASE_URL);
  await fixture.jar.setCookie('expired=expired-secret; Max-Age=0; Path=/; Secure', BASE_URL);
  await saveSession(fixture.sessionFile, fixture.jar);
  const client = fixture.client({ fetchImpl: () => assert.fail('No applicable cookies') });
  assert.equal((await client.call('me')).error!.code, 'SESSION_EXPIRED');
  const malformed = new CookieJar();
  await malformed.setCookie('sessionid=foreign-secret; Path=/; Secure', 'https://attacker.invalid');
  await saveSession(fixture.sessionFile, malformed);
  fixture.advance();
  assert.equal((await client.call('me')).error!.code, 'SESSION_INVALID');
});

test('browser cookie export retains only applicable authentication, CSRF, and challenge cookies', async () => {
  const jar = await browserCookiesToJar([
    { name: 'sessionid', value: 'valid', domain: '.clubhouse.com', path: '/web_api', secure: true, httpOnly: true, expires: -1, sameSite: 'Lax' },
    { name: 'csrftoken', value: 'csrf-valid', domain: 'www.clubhouse.com', path: '/', secure: true, httpOnly: false, expires: -1, sameSite: 'None' },
    { name: '__cf_bm', value: 'challenge-valid', domain: '.clubhouse.com', path: '/', secure: true, httpOnly: true, expires: -1, sameSite: 'None' },
    { name: 'sessionid', value: 'foreign', domain: '.attacker.invalid', path: '/', secure: true, expires: -1 },
    { name: 'sessionid', value: 'sibling', domain: 'api.clubhouse.com', path: '/', secure: true, expires: -1 },
    { name: 'csrftoken', value: 'wrong-path', domain: 'www.clubhouse.com', path: '/unrelated', secure: true, expires: -1 },
    { name: 'sessionid', value: 'expired', domain: 'www.clubhouse.com', path: '/', secure: true, expires: 1 },
    { name: '_ga', value: 'analytics', domain: '.clubhouse.com', path: '/', secure: true, expires: -1 },
    { name: 'arbitrary_auth_name', value: 'unobserved', domain: 'www.clubhouse.com', path: '/', secure: true, expires: -1 },
  ]);
  assert.equal(await jar.getCookieString(`${BASE_URL}/web_api/me`), 'sessionid=valid; csrftoken=csrf-valid; __cf_bm=challenge-valid');
  assert.equal(await jar.getCookieString(`${BASE_URL}/`), 'csrftoken=csrf-valid; __cf_bm=challenge-valid');
  const session = (await jar.getCookies(`${BASE_URL}/web_api/me`)).find((cookie) => cookie.key === 'sessionid');
  assert.ok(session);
  assert.equal(session.domain, 'clubhouse.com');
  assert.equal(session.hostOnly, false);
  assert.equal(session.path, '/web_api');
  assert.equal(session.secure, true);
  assert.equal(session.httpOnly, true);
  assert.equal(session.sameSite, 'lax');
});

sessionTest('GET query preserves false and zero without coercion and without a request body', async (t) => {
  const fixture = await sessionFixture(t);
  const client = fixture.client({ fetchImpl: async (url, init) => {
    assert.equal(new URL(url).search, '?limit=0&include_read=false');
    assert.equal(init.body, undefined);
    return jsonResponse({ messages: [], next_cursor: null });
  } });
  const result = await client.call('messages', { limit: 0, include_read: false });
  assert.deepEqual(result.data, { messages: [], next_cursor: null });
});

test('foreign server overrides and credential inputs are never exposed', () => {
  const spec = fixtureSpec();
  const target: OpenApiOperation = spec.paths['/web_api/me'].post;
  target.servers = [{ url: 'https://attacker.invalid' }];
  assert.throws(() => compileContract(spec));
  delete target.servers;
  spec.paths['/web_api/me'].post.requestBody.content['application/json'].schema.properties = { access_token: { type: 'string' } };
  assert.throws(() => compileContract(spec));
  assert.throws(() => resolveSessionFile({ CLUBHOUSE_SESSION_FILE: 'relative.json' }));
});

sessionTest('unstructured non-JSON errors are withheld and recursive redaction preserves nonsensitive data', async (t) => {
  const fixture = await sessionFixture(t);
  const client = fixture.client({ fetchImpl: async () => new Response('<html>session-secret</html>', { status: 503, headers: { 'content-type': 'text/html' } }) });
  const result = await client.call('me');
  assert.equal(result.error!.code, 'UPSTREAM_NON_JSON');
  assert.equal(JSON.stringify(result).includes('session-secret'), false);
  assert.deepEqual(redact({ rows: [{ id: 9, author_id: 7, username: 'ada', authorization: 'secret', auth: 'credential', csrf: 'csrf-secret', note: 'Bearer opaque' }] }), {
    rows: [{ id: 9, author_id: 7, username: 'ada', authorization: '[REDACTED]', auth: '[REDACTED]', csrf: '[REDACTED]', note: 'Bearer [REDACTED]' }],
  });
});

sessionTest('HTTP success with an explicit business failure is not reported as a completed action', async (t) => {
  const fixture = await sessionFixture(t);
  const client = fixture.client({ fetchImpl: async () => jsonResponse({ success: false, error_message: 'Action denied', access_token: 'must-stay-private' }) });
  const result = await client.call('me');
  assert.equal(result.ok, false);
  assert.equal(result.status, 200);
  assert.equal(result.error!.code, 'UPSTREAM_BUSINESS_ERROR');
  assert.deepEqual(result.data, { success: false, error_message: 'Action denied', access_token: '[REDACTED]' });
  validEnvelope(result);
});

sessionTest('missing CSRF blocks POST while an applicable session cookie still permits GET', async (t) => {
  const fixture = await sessionFixture(t, { populate: false });
  await fixture.jar.setCookie('unknown_session=session-secret; Path=/; Secure; HttpOnly', BASE_URL);
  await saveSession(fixture.sessionFile, fixture.jar);
  let dispatches = 0;
  const client = fixture.client({ fetchImpl: async () => { dispatches++; return jsonResponse({ messages: [] }); } });
  assert.equal((await client.call('me')).error!.code, 'SESSION_CSRF_MISSING');
  assert.equal(dispatches, 0);
  fixture.advance();
  assert.equal((await client.call('messages')).ok, true);
  assert.equal(dispatches, 1);
});

sessionTest('a timed-out remote write is never retried automatically and does not poison concurrency state', async (t) => {
  const fixture = await sessionFixture(t);
  let dispatches = 0;
  const client = fixture.client({
    enableWrites: true, timeoutMs: 5,
    fetchImpl: async (_url, { signal }) => {
      dispatches++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('private-network-details')), { once: true });
      });
    },
  });
  const timedOut = await client.call('update_name', { name: 'Ada' });
  assert.equal(timedOut.error!.code, 'REQUEST_TIMEOUT');
  assert.equal(timedOut.error!.details.requestAttempted, true);
  assert.equal(timedOut.error!.details.remoteOutcome, 'unknown');
  assert.equal(timedOut.error!.details.mutationMayHaveCompleted, true);
  assert.equal(timedOut.error!.details.automaticRetry, false);
  assert.equal(JSON.stringify(timedOut).includes('private-network-details'), false);
  assert.equal(dispatches, 1);
  fixture.advance();
  const next = fixture.client({ fetchImpl: async () => jsonResponse({ name: 'Ada' }) });
  assert.equal((await next.call('me')).ok, true);
  validEnvelope(timedOut);
});

sessionTest('non-JSON upstream 429 persists cooldown and prevents another remote dispatch', async (t) => {
  const fixture = await sessionFixture(t);
  let dispatches = 0;
  const fetchImpl = async () => {
    dispatches++;
    return new Response('<h1>Slow down</h1>', { status: 429, headers: { 'content-type': 'text/html', 'retry-after': '120' } });
  };
  const first = await fixture.client({ fetchImpl }).call('me');
  assert.equal(first.error!.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(first.status, 429);
  assert.equal(first.data, null);
  assert.equal(first.error!.details.retryAfterMs, 120000);
  assert.equal(first.error!.details.context!.responseFormat, 'non-json');
  fixture.advance(119999);
  const blocked = await fixture.client({ fetchImpl }).call('me');
  assert.equal(blocked.error!.code, 'RATE_LIMITED');
  assert.equal(blocked.error!.details.retryAfterMs, 1);
  assert.equal(dispatches, 1);
  fixture.advance(1);
  await fixture.client({ fetchImpl }).call('me');
  assert.equal(dispatches, 2);
});

sessionTest('response-issued credentials echoed in nonsensitive error fields never reach tool outputs', async (t) => {
  const fixture = await sessionFixture(t);
  const rtc = 'fixture-rtc-credential-123456';
  const control = 'fixture-control-credential-123456';
  const client = fixture.client({ fetchImpl: async () => jsonResponse({
    success: false, token: rtc, nested: { pubnub_token: control },
    error_message: `Rejected ${rtc}; control ${control}`,
  }) });
  const result = await client.call('me');
  assert.ok(isJsonObject(result.data));
  assert.equal(result.error!.code, 'UPSTREAM_BUSINESS_ERROR');
  assert.equal(JSON.stringify(result).includes(rtc), false);
  assert.equal(JSON.stringify(result).includes(control), false);
  assert.equal(result.data.token, '[REDACTED]');
});
