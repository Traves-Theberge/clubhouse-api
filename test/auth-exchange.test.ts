import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticatedSessionCookies, authExchangeVerified, authResponseMetadata } from '../src/login.js';

const now = 1_800_000_000_000;
function credentials() {
  return [
    { name: 'sessionid', value: 'fixture-session-secret', domain: 'www.clubhouse.com', path: '/', expires: now / 1000 + 60, secure: true, httpOnly: true },
    { name: 'csrftoken', value: 'fixture-csrf-secret', domain: 'www.clubhouse.com', path: '/', expires: -1, secure: true, httpOnly: false },
  ];
}

const completed = {
  phase: 'complete', method: 'POST', status: 200, metadataComplete: true,
  flags: { is_verified: true, success: true },
};

test('protected business success is required independently of cookie presence', () => {
  for (const identity of [null, [], {}, { success: false }, { success: 'true' }, { success: true, error_message: 'rejected' }]) {
    assert.equal(authenticatedSessionCookies(identity, credentials(), now), null);
  }
  assert.deepEqual(authenticatedSessionCookies({ success: true }, credentials(), now), credentials());
});

test('expired, insecure, script-accessible, or inapplicable session credentials cannot authenticate', () => {
  for (const patch of [
    { expires: now / 1000 }, { expires: now / 1000 - 1 }, { expires: NaN },
    { secure: false }, { httpOnly: false }, { value: '' },
    { domain: 'clubhouse.com' }, { domain: '.example.com' },
    { path: '/web_api/me/other' }, { path: '/web_api/m' },
  ]) {
    const cookies = credentials();
    Object.assign(cookies[0], patch);
    assert.equal(authenticatedSessionCookies({ success: true }, cookies, now), null, JSON.stringify(patch));
  }
  const cookies = credentials();
  cookies[0].domain = '.clubhouse.com';
  cookies[0].expires = -1;
  assert.ok(authenticatedSessionCookies({ success: true }, cookies, now));
});

test('CSRF context is necessary and analytics cookies are excluded from export', () => {
  const cookies = credentials();
  assert.equal(authenticatedSessionCookies({ success: true }, cookies.slice(0, 1), now), null);
  cookies[1].expires = now / 1000;
  assert.equal(authenticatedSessionCookies({ success: true }, cookies, now), null);
  cookies[1].expires = -1;
  cookies.push({ ...cookies[0], name: '__cf_bm', httpOnly: true });
  cookies.push({ ...cookies[0], name: 'analytics_identity', value: 'fixture-analytics-secret' });
  const selected = authenticatedSessionCookies({ success: true }, cookies, now);
  assert.ok(selected);
  assert.deepEqual(selected.map(({ name }) => name), ['sessionid', 'csrftoken', '__cf_bm']);
});

test('started phone authentication requires the latest completed successful verification response', () => {
  const start = { phase: 'start', method: 'POST', status: 200, flags: { success: true }, metadataComplete: true };
  assert.equal(authExchangeVerified([]), true);
  assert.equal(authExchangeVerified([start]), false);
  assert.equal(authExchangeVerified([start, { phase: 'complete', method: 'POST' }]), false);
  assert.equal(authExchangeVerified([start, completed]), true);
  for (const patch of [
    { status: 400 }, { status: 302 }, { metadataComplete: false }, { method: 'GET' },
    { flags: { success: true } }, { flags: { is_verified: false } },
    { flags: { is_verified: true, success: false } },
  ]) {
    assert.equal(authExchangeVerified([start, { ...completed, ...patch }]), false, JSON.stringify(patch));
  }
  assert.equal(authExchangeVerified([completed, { phase: 'resend', method: 'POST' }]), false);
  assert.equal(authExchangeVerified([completed, { ...completed, flags: { is_verified: false } }]), false);
  assert.equal(authExchangeVerified([completed], true), false);
});

test('handshake metadata retains only names and actual boolean verification flags', () => {
  const body = {
    success: true, is_verified: true, phone_number: 'fixture-phone-secret',
    verification_code: 'fixture-code-secret', sessionid: 'fixture-session-secret',
    tokens: { web_rc_token: 'fixture-captcha-secret' },
    access_token: 'fixture-access-secret', error_message: 'fixture-error-secret',
  };
  const result = authResponseMetadata(body, [
    { name: 'Set-Cookie', value: 'sessionid=fixture-cookie-secret; Path=/; Secure; HttpOnly' },
    { name: 'set-cookie', value: 'csrftoken=fixture-csrf-secret; Path=/' },
    { name: 'authorization', value: 'Bearer fixture-header-secret' },
  ]);
  assert.deepEqual(result.flags, { success: true, is_verified: true });
  assert.deepEqual(result.setCookieNames, ['sessionid', 'csrftoken']);
  assert.ok(result.responseFields.includes('tokens.web_rc_token'));
  assert.equal(JSON.stringify(result).includes('fixture-'), false);
  assert.deepEqual(authResponseMetadata({ success: 'true', is_verified: 1 }).flags, {});
});
