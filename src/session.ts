import { mkdir, readFile, writeFile, rename, chmod, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Cookie, CookieJar, domainMatch } from 'tough-cookie';
import { BASE_URL, PROJECT_ROOT } from './contract.js';
import { forgetProtectedSession, protectSessionData, unprotectSessionData } from './protection.js';

import type { ActionableErrorDetails } from './api-types.js';

export interface BrowserCookie { name: string; value: string; domain: string; path: string; expires: number; secure: boolean; httpOnly?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }
export interface SessionSerializer { serialize(): Promise<unknown> }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function errorCode(error: unknown): unknown { return isRecord(error) ? error.code : undefined; }

export const CREDENTIAL_COOKIE_NAMES: Readonly<Record<string, true>> = Object.freeze({ sessionid: true, csrftoken: true, __cf_bm: true });

export class LocalError extends Error {
  details?: ActionableErrorDetails;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LocalError';
    this.code = code;
  }
}

export function resolveSessionFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CLUBHOUSE_SESSION_FILE;
  if (configured && !isAbsolute(configured)) {
    throw new LocalError('SESSION_PATH_INVALID', 'CLUBHOUSE_SESSION_FILE must be an absolute path. Fix the local environment setting and try again.');
  }
  return configured || join(PROJECT_ROOT, '.local', 'session.json');
}

export async function loadSession(path: string): Promise<CookieJar> {
  let stored: unknown;
  try {
    const contents = await readFile(path, 'utf8');
    if (Buffer.byteLength(contents) > 1024 * 1024) throw new Error('Oversized session');
    stored = JSON.parse(contents);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new LocalError('SESSION_MISSING', 'No local browser session exists. Run npm run login in this project, then try again.');
    }
    throw new LocalError('SESSION_INVALID', 'The local session file cannot be read or is malformed. Run npm run login to replace it.');
  }
  if (isRecord(stored) && stored.version === 1) {
    throw new LocalError('SESSION_INVALID', 'Legacy plaintext sessions are not accepted. Run npm run login to replace it.');
  }
  let serialized: unknown;
  try {
    serialized = JSON.parse(await unprotectSessionData(stored));
  } catch (error) {
    if (errorCode(error) === 'SESSION_PROTECTION_UNSUPPORTED') throw error;
    throw new LocalError('SESSION_INVALID', 'The protected local session cannot be opened. Unlock the saving user’s OS credential store, or run npm run login to replace it. Sessions are not portable across operating systems or user accounts.');
  }
  return deserializeSessionJar(serialized);
}

export async function deserializeSessionJar(serialized: unknown): Promise<CookieJar> {
  try {
    if (!isRecord(serialized) || serialized.version === undefined || !Array.isArray(serialized.cookies)) {
      throw new Error('Invalid session format');
    }
    const jar = await CookieJar.deserialize(serialized);
    // A local file is not authority to send cookies to another host.
    const cookies: unknown[] = serialized.cookies;
    for (const entry of cookies) {
      if (!isRecord(entry) || typeof entry.key !== 'string' || typeof entry.value !== 'string' ||
          typeof entry.domain !== 'string' || !domainMatch('www.clubhouse.com', entry.domain) ||
          (entry.hostOnly && entry.domain !== 'www.clubhouse.com')) {
        throw new Error('Invalid cookie scope');
      }
    }
    return jar;
  } catch {
    throw new LocalError('SESSION_INVALID', 'The local session file has invalid cookie storage. Run npm run login to replace it.');
  }
}

export async function saveSession(path: string, jar: SessionSerializer): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let protectedSession: unknown;
  let previous: unknown;
  let committed = false;
  try {
    try { previous = JSON.parse(await readFile(path, 'utf8')); } catch {}
    const serialized = await jar.serialize();
    protectedSession = await protectSessionData(JSON.stringify(serialized));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, `${JSON.stringify(protectedSession, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    committed = true;
    await forgetProtectedSession(previous);
    await chmod(path, 0o600);
  } catch (error) {
    if (errorCode(error) === 'SESSION_PROTECTION_UNSUPPORTED') throw error;
    throw new LocalError('SESSION_SAVE_FAILED', 'The local browser session could not be protected and saved. Check the OS credential store and access to CLUBHOUSE_SESSION_FILE before trying again; do not repeat a remote write blindly.');
  } finally {
    await unlink(temporary).catch(() => {});
    if (!committed) await forgetProtectedSession(protectedSession);
  }
}

export async function browserCookiesToJar(cookies: readonly BrowserCookie[], urls: readonly string[] = [`${BASE_URL}/`, `${BASE_URL}/web_api/me`]) {
  const jar = new CookieJar();
  for (const entry of cookies) {
    if (!Object.hasOwn(CREDENTIAL_COOKIE_NAMES, entry.name)) continue;
    const domain = entry.domain?.replace(/^\./, '');
    if (!domain || !domainMatch('www.clubhouse.com', domain)) continue;
    const cookie = new Cookie({
      key: entry.name,
      value: entry.value,
      domain,
      hostOnly: !entry.domain.startsWith('.'),
      path: entry.path || '/',
      secure: entry.secure,
      httpOnly: entry.httpOnly,
      sameSite: entry.sameSite?.toLowerCase() as 'strict' | 'lax' | 'none' | undefined,
      ...(entry.expires > 0 ? { expires: new Date(entry.expires * 1000) } : {}),
    });
    try {
      await jar.setCookie(cookie, `${BASE_URL}${entry.path || '/'}`);
    } catch {
      // A browser can contain unrelated or inapplicable cookies; never export them.
    }
  }
  const applicable = new Map<string, Cookie>();
  for (const url of urls) {
    const parsed = new URL(url);
    if (parsed.origin !== BASE_URL) throw new LocalError('UNAPPROVED_HOST', 'Only the approved Clubhouse origin may receive local cookies.');
    for (const cookie of await jar.getCookies(url)) {
      applicable.set(`${cookie.domain}\n${cookie.path}\n${cookie.key}`, cookie);
    }
  }
  const filtered = new CookieJar();
  for (const cookie of applicable.values()) await filtered.setCookie(cookie, `${BASE_URL}${cookie.path}`);
  return filtered;
}
