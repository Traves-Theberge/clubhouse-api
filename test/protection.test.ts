import test from 'node:test';
import type { TestContext, TestFn } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { BASE_URL } from '../src/contract.js';
import { LocalError, loadSession, saveSession } from '../src/session.js';
import { ProtectionError, forgetProtectedSession, protectSessionData, unprotectSessionData } from '../src/protection.js';

const windows = process.platform === 'win32';
const windowsTest = (name: string, fn: TestFn) => test(name, {
  skip: !windows ? 'Windows DPAPI is required; plaintext fallback is deliberately unsupported.' : false,
}, fn);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-ai-protection-'));
  t.after(async () => {
    try { await forgetProtectedSession(JSON.parse(await readFile(join(directory, 'session.json'), 'utf8'))); } catch {}
    await rm(directory, { recursive: true, force: true });
  });
  const sessionFile = join(directory, 'session.json');
  const jar = new CookieJar();
  await jar.setCookie('sessionid=synthetic-session-private; Path=/; Secure; HttpOnly; SameSite=None; Expires=Thu, 01 Jan 2099 00:00:00 GMT', BASE_URL);
  await jar.setCookie('csrftoken=synthetic-csrf-private; Path=/; Secure; SameSite=None', BASE_URL);
  return { directory, sessionFile, jar };
}

function protectionFailure(error: unknown) {
  assert.ok(error instanceof ProtectionError);
  assert.equal(error.code, 'SESSION_PROTECTION_FAILED');
  assert.equal(error.message.includes('synthetic-session-private'), false);
  assert.equal(error.message.includes('synthetic-csrf-private'), false);
  assert.equal(error.cause, undefined);
  return true;
}

windowsTest('DPAPI roundtrip preserves credential values, scopes, flags, and expiration without plaintext at rest', async (t) => {
  const { directory, sessionFile, jar } = await fixture(t);
  await saveSession(sessionFile, jar);
  const stored = await readFile(sessionFile, 'utf8');
  assert.equal(stored.includes('synthetic-session-private'), false);
  assert.equal(stored.includes('synthetic-csrf-private'), false);
  assert.equal(stored.includes('sessionid'), false);
  const restored = await loadSession(sessionFile);
  assert.equal(await restored.getCookieString(BASE_URL), 'sessionid=synthetic-session-private; csrftoken=synthetic-csrf-private');
  const cookie = (await restored.getCookies(BASE_URL)).find((entry) => entry.key === 'sessionid');
  assert.ok(cookie);
  assert.equal(cookie.domain, 'www.clubhouse.com');
  assert.equal(cookie.hostOnly, true);
  assert.equal(cookie.path, '/');
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, 'none');
  assert.ok(cookie.expires instanceof Date);
  assert.equal(cookie.expires.toISOString(), '2099-01-01T00:00:00.000Z');
  assert.deepEqual(await readdir(directory), ['session.json']);
});

windowsTest('DPAPI rejects modified and truncated ciphertext instead of returning partial credentials', async (t) => {
  const { jar } = await fixture(t);
  const envelope = await protectSessionData(JSON.stringify(await jar.serialize()));
  assert.equal(envelope.protection, 'windows-dpapi-current-user');
  assert.ok('ciphertext' in envelope);
  const bytes = Buffer.from(envelope.ciphertext, 'base64');
  const modified = Buffer.from(bytes);
  modified[Math.floor(modified.length / 2)] ^= 1;
  for (const ciphertext of [modified.toString('base64'), bytes.subarray(0, bytes.length - 1).toString('base64')]) {
    await assert.rejects(unprotectSessionData({ ...envelope, ciphertext }), protectionFailure);
  }
});

windowsTest('strict protected envelope validation rejects malformed storage and unknown protection schemes', async () => {
  for (const envelope of [
    null,
    { version: 1, jar: { cookies: [] } },
    { version: 2, protection: 'plaintext', ciphertext: 'AAAA' },
    { version: 2, protection: 'windows-dpapi-current-user', ciphertext: '' },
    { version: 2, protection: 'windows-dpapi-current-user', ciphertext: '%%%=' },
    { version: 2, protection: 'windows-dpapi-current-user', ciphertext: 'AAA' },
    { version: 2, protection: 'windows-dpapi-current-user', ciphertext: 'AB==' },
    { version: 2, protection: 'windows-dpapi-current-user', ciphertext: 'AAAA', jar: { cookies: [] } },
  ]) {
    await assert.rejects(unprotectSessionData(envelope), protectionFailure);
  }
});

windowsTest('protection preserves UTF-8 payloads and rejects oversized inputs before any session file write', async (t) => {
  const plaintext = JSON.stringify({ value: 'synthetic-session-private / café / 日本語' });
  assert.equal(await unprotectSessionData(await protectSessionData(plaintext)), plaintext);
  await assert.rejects(protectSessionData(''), protectionFailure);
  await assert.rejects(protectSessionData('x'.repeat(512 * 1024 + 1)), protectionFailure);
  const { directory, sessionFile } = await fixture(t);
  await writeFile(sessionFile, 'existing-file-must-remain');
  await assert.rejects(saveSession(sessionFile, {
    serialize: async () => ({ cookies: [], value: 'x'.repeat(512 * 1024 + 1) }),
  }), { code: 'SESSION_SAVE_FAILED' });
  assert.equal(await readFile(sessionFile, 'utf8'), 'existing-file-must-remain');
  assert.deepEqual(await readdir(directory), ['session.json']);
});

test('normal loading refuses legacy plaintext credentials without changing the source', async (t) => {
  const { sessionFile, jar } = await fixture(t);
  const legacy = JSON.stringify({ version: 1, jar: await jar.serialize() });
  await writeFile(sessionFile, legacy);
  await assert.rejects(loadSession(sessionFile), (error: unknown) => {
    assert.ok(error instanceof LocalError);
    assert.equal(error.code, 'SESSION_INVALID');
    assert.equal(error.message.includes('synthetic-session-private'), false);
    return true;
  });
  assert.equal(await readFile(sessionFile, 'utf8'), legacy);
});

test('unsupported operating systems fail explicitly without plaintext fallback or a created session file', { skip: ['win32', 'darwin', 'linux'].includes(process.platform) }, async (t) => {
  const { directory, sessionFile, jar } = await fixture(t);
  await assert.rejects(protectSessionData('synthetic-session-private'), { code: 'SESSION_PROTECTION_UNSUPPORTED' });
  await assert.rejects(unprotectSessionData({ version: 2, protection: 'windows-dpapi-current-user', ciphertext: 'AAAA' }), { code: 'SESSION_PROTECTION_UNSUPPORTED' });
  await assert.rejects(saveSession(sessionFile, jar), { code: 'SESSION_PROTECTION_UNSUPPORTED' });
  assert.deepEqual(await readdir(directory), []);
});

test('native vault persists credentials across saves and retires the previous entry', {
  skip: !['darwin', 'linux'].includes(process.platform) || process.env.CLUBHOUSE_TEST_OS_VAULT !== '1'
    ? 'Run CLUBHOUSE_TEST_OS_VAULT=1 npm test on macOS/Linux with an unlocked native vault.' : false,
}, async (t) => {
  const { sessionFile, jar } = await fixture(t);
  await saveSession(sessionFile, jar);
  const previous: unknown = JSON.parse(await readFile(sessionFile, 'utf8'));
  assert.equal((await readFile(sessionFile, 'utf8')).includes('synthetic-session-private'), false);
  assert.equal(await (await loadSession(sessionFile)).getCookieString(BASE_URL), 'sessionid=synthetic-session-private; csrftoken=synthetic-csrf-private');
  await jar.setCookie('sessionid=rotated-native-session; Path=/; Secure; HttpOnly', BASE_URL);
  await saveSession(sessionFile, jar);
  assert.equal(await (await loadSession(sessionFile)).getCookieString(BASE_URL), 'sessionid=rotated-native-session; csrftoken=synthetic-csrf-private');
  await assert.rejects(unprotectSessionData(previous), protectionFailure);
  const current: unknown = JSON.parse(await readFile(sessionFile, 'utf8'));
  await forgetProtectedSession(current);
  await assert.rejects(loadSession(sessionFile), { code: 'SESSION_INVALID' });
});
