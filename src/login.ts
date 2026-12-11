// Must initialize privacy checks before Playwright caches diagnostic modes.
import { browserDiagnosticsUnsafe } from './browser-privacy.js';
import { createRequire } from 'node:module';
import type { BrowserType, BrowserContext, Request, Response } from 'playwright';
import type { BrowserCookie } from './session.js';
import type { RateLimiter } from './rate-limit.js';

export interface AuthMetadata { responseFields: string[]; flags: { success?: boolean; is_verified?: boolean }; setCookieNames: string[] }
export interface AuthExchangeEvent { phase: string; method: string; status?: number; path?: string; requestFields?: string[]; metadataComplete?: boolean; flags?: AuthMetadata['flags']; responseFields?: string[]; setCookieNames?: string[] }
export interface LoginOptions { sessionFile?: string; timeoutMs?: number; notify?: (message: string) => void; rateLimiter?: RateLimiter }
import { BASE_URL, compileContract, loadSpecification } from './contract.js';
import { CREDENTIAL_COOKIE_NAMES, LocalError, browserCookiesToJar, resolveSessionFile, saveSession } from './session.js';
import { verifyBrowserIdentity } from './login-verification.js';

// Constant CJS interop runs after the privacy snapshot; ESM linking can initialize CJS SDK imports early.
const { chromium }: { chromium: BrowserType } = createRequire(import.meta.url)('playwright');

export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

const AUTH_PATHS: Record<string, string> = {
  '/web_api/start_phone_number_web_auth': 'start',
  '/web_api/complete_phone_number_web_auth': 'complete',
  '/web_api/resend_phone_number_auth': 'resend',
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fieldNames(value: unknown, prefix = '', depth = 0): string[] {
  if (!isObject(value) || depth > 3) return [];
  const names: string[] = [];
  for (const name of Object.keys(value).slice(0, 64)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) continue;
    const path = prefix ? `${prefix}.${name}` : name;
    names.push(path);
    names.push(...fieldNames(value[name], path, depth + 1));
  }
  return names;
}

// Bodies are inspected transiently, never returned or retained in event records.
export function authResponseMetadata(body: unknown, headers: readonly { name: string; value: string }[] = []): AuthMetadata {
  const flags: AuthMetadata['flags'] = {};
  for (const name of ['success', 'is_verified'] as const) {
    if (isObject(body) && typeof body[name] === 'boolean') flags[name] = body[name];
  }
  const setCookieNames = new Set<string>();
  for (const header of headers) {
    if (header.name?.toLowerCase() !== 'set-cookie' || typeof header.value !== 'string') continue;
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]{0,63})=/.exec(header.value);
    if (match) setCookieNames.add(match[1]);
  }
  return { responseFields: fieldNames(body), flags, setCookieNames: [...setCookieNames] };
}

function cookieApplies(cookie: BrowserCookie, url: URL, now: number) {
  if (typeof cookie.value !== 'string' || !cookie.value || typeof cookie.domain !== 'string') return false;
  const domain = cookie.domain.replace(/^\./, '').toLowerCase();
  if (cookie.domain.startsWith('.')) {
    if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return false;
  } else if (url.hostname !== domain) return false;
  const path = cookie.path || '/';
  if (url.pathname !== path && !(url.pathname.startsWith(path) && (path.endsWith('/') || url.pathname[path.length] === '/'))) return false;
  if (!Number.isFinite(cookie.expires) || (cookie.expires !== -1 && cookie.expires * 1000 <= now)) return false;
  return !cookie.secure || url.protocol === 'https:';
}

// The protected business response and both credential contexts are necessary.
// Analytics cookies or an HTTP 200 by itself cannot authenticate a session.
export function authenticatedSessionCookies(identity: unknown, cookies: readonly BrowserCookie[], now = Date.now()): BrowserCookie[] | null {
  if (!isObject(identity) || identity.success !== true || identity.error_message) return null;
  const url = new URL(`${BASE_URL}/web_api/me`);
  const applicable = cookies.filter((cookie) => cookieApplies(cookie, url, now));
  if (!applicable.some((cookie) => cookie.name === 'sessionid' && cookie.secure === true && cookie.httpOnly === true)
    || !applicable.some((cookie) => cookie.name === 'csrftoken')) return null;
  return applicable.filter((cookie) => Object.hasOwn(CREDENTIAL_COOKIE_NAMES, cookie.name));
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LocalError('LOGIN_TIMEOUT', 'Authentication was not confirmed within the bounded login window. No session was exported.')), Math.max(1, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function authExchangeVerified(events: readonly AuthExchangeEvent[], truncated = false): boolean {
  if (truncated) return false;
  if (!events.length) return true; // Existing-session verification requires the separate protected-me predicate.
  const last = events.at(-1);
  return last?.phase === 'complete' && last.method === 'POST' && typeof last.status === 'number' && last.status >= 200 && last.status < 300
    && last.metadataComplete === true && last.flags?.is_verified === true && last.flags.success !== false;
}

function observeAuthExchange(context: BrowserContext, deadline: number) {
  const events: AuthExchangeEvent[] = [];
  const requests = new Map<Request, AuthExchangeEvent>();
  const pending = new Set<Promise<void>>();
  let active = true;
  let truncated = false;
  const onRequest = (request: Request) => {
    if (!active || Date.now() >= deadline) return;
    let url;
    try { url = new URL(request.url()); } catch { return; }
    const phase = url.origin === BASE_URL && Object.hasOwn(AUTH_PATHS, url.pathname) && AUTH_PATHS[url.pathname];
    if (!phase) return;
    if (events.length >= 128) { truncated = true; return; }
    let fields: string[] = [];
    try { fields = fieldNames(request.postDataJSON()); } catch {
      // Some browser requests use form encoding. Only names survive this scope.
      try {
        const type = request.headers()['content-type'] ?? '';
        if (type.includes('application/x-www-form-urlencoded')) {
          fields = [...new Set(new URLSearchParams(request.postData() ?? '').keys())]
            .filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)).slice(0, 64);
        }
      } catch {}
    }
    const event: AuthExchangeEvent = { phase, method: request.method(), path: url.pathname, requestFields: fields };
    events.push(event);
    requests.set(request, event);
  };
  const onResponse = (response: Response) => {
    const event = requests.get(response.request());
    requests.delete(response.request());
    if (!active || !event || Date.now() >= deadline) return;
    event.status = response.status();
    const eventDeadline = Math.min(deadline, Date.now() + 5_000);
    const task = (async () => {
      try {
        const headers = await beforeDeadline(response.headersArray(), eventDeadline);
        if (!active || Date.now() >= eventDeadline) return;
        Object.assign(event, authResponseMetadata(null, headers));
        const type = headers.find(({ name }) => name.toLowerCase() === 'content-type')?.value ?? '';
        if (/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(type)) {
          const body = await beforeDeadline(response.json(), eventDeadline);
          if (!active || Date.now() >= eventDeadline) return;
          Object.assign(event, authResponseMetadata(body, headers));
        }
        event.metadataComplete = true;
      } catch {
        // A missing/late body is incomplete evidence, not an unhandled event error.
        if (active) event.metadataComplete = false;
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  context.on('request', onRequest);
  context.on('response', onResponse);
  return {
    async settle() {
      await beforeDeadline(Promise.all([...pending]), deadline);
    },
    verified() {
      return authExchangeVerified(events, truncated);
    },
    result() {
      return {
        transport: 'cookie',
        sessionCookie: 'sessionid',
        completionObserved: events.some((event) => event.phase === 'complete' && Number.isInteger(event.status)),
        cookieIssuedObserved: events.some((event) => event.phase === 'complete' && event.flags?.is_verified === true && event.setCookieNames?.includes('sessionid')),
        events: events.map((event) => ({ ...event })),
      };
    },
    stop() {
      active = false;
      context.off('request', onRequest);
      context.off('response', onResponse);
      requests.clear();
    },
  };
}

export async function login({ sessionFile = resolveSessionFile(), timeoutMs = LOGIN_TIMEOUT_MS, notify = () => {}, rateLimiter }: LoginOptions = {}) {
  if (browserDiagnosticsUnsafe()) throw new LocalError('BROWSER_LOGGING_UNSAFE', 'Private browser login requires a fresh process with DEBUG, DEBUG_FILE, PWDEBUG and PWDEBUGIMPL unset, importing this service before Playwright. Diagnostic logging can expose credentials; renderer console suppression is not sufficient.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Login timeout must be a positive integer.');
  const deadline = Date.now() + timeoutMs;
  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  let exchange: ReturnType<typeof observeAuthExchange> | undefined;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: false, timeout: Math.min(30_000, timeoutMs) });
  } catch {
    try {
      browser = await chromium.launch({ headless: false, timeout: Math.min(30_000, Math.max(1, deadline - Date.now())) });
    } catch {
      throw new LocalError('BROWSER_UNAVAILABLE', 'Could not launch installed Google Chrome or managed Chromium. Install Chrome, or run npx playwright install chromium, then npm run login.');
    }
  }
  try {
    const context = await browser.newContext();
    exchange = observeAuthExchange(context, deadline);
    const page = await context.newPage();
    notify('Complete Clubhouse sign-in directly in the opened browser. Type your phone number and SMS code there, not into MCP tools. Complete any normal CAPTCHA yourself.');
    notify("Before pressing Next, select your phone number's actual country/region; do not leave the default USA selection for a number from another region. The USA and Canada share +1, but the region selection still matters. If the selector supplies the country code, enter the national number without duplicating that code.");
    notify('If no SMS arrives, check the selected country/region and number format, then check whether the website reached the code-entry screen or showed an error. Do not repeatedly press Next or resend automatically.');
    await page.goto(`${BASE_URL}/signin`, { waitUntil: 'domcontentloaded', timeout: Math.min(30_000, Math.max(1, deadline - Date.now())) });
    while (Date.now() < deadline) {
      if (!browser.isConnected() || page.isClosed()) throw new LocalError('LOGIN_CANCELLED', 'The login browser was closed before authentication was confirmed. Run npm run login again.');
      const cookies = await context.cookies(`${BASE_URL}/web_api/me`);
      const csrf = cookies.find((cookie) => cookie.name === 'csrftoken'
        && cookieApplies(cookie, new URL(`${BASE_URL}/web_api/me`), Date.now()));
      if (csrf && cookies.some((cookie) => cookie.name === 'sessionid' && cookie.secure && cookie.httpOnly
        && cookieApplies(cookie, new URL(`${BASE_URL}/web_api/me`), Date.now()))) {
        let verifiedJar;
        try {
          const identity = await verifyBrowserIdentity(context, { csrf: csrf.value, deadline, rateLimiter });
          const credentials = authenticatedSessionCookies(identity, await context.cookies(`${BASE_URL}/web_api/me`));
          if (!credentials) throw new LocalError('LOGIN_NOT_AUTHENTICATED', 'Protected identity or credential context was not confirmed. No automatic verification retry or session export occurred.');
          await exchange.settle();
          if (!exchange.verified()) throw new LocalError('LOGIN_NOT_AUTHENTICATED', 'Phone verification completion was not confirmed. No session was exported.');
          const operations = compileContract(await loadSpecification());
          const urls = [...operations.values()].map(({ path }) => `${BASE_URL}${path.replace(/\{[^}]+\}/g, 'cookie-scope-probe')}`);
          const jar = await browserCookiesToJar(credentials, [`${BASE_URL}/`, ...urls]);
          const savedCookies = await jar.getCookies(`${BASE_URL}/web_api/me`);
          if (!savedCookies.some((cookie) => cookie.key === 'sessionid' && cookie.secure && cookie.httpOnly)
            || !savedCookies.some((cookie) => cookie.key === 'csrftoken')) {
            throw new LocalError('LOGIN_NOT_AUTHENTICATED', 'The browser did not provide applicable sessionid and CSRF cookies after the authentication check. No session was exported.');
          }
          if (Date.now() >= deadline) throw new LocalError('LOGIN_TIMEOUT', 'The bounded login window expired before session export. No session was exported.');
          verifiedJar = jar;
        } catch (error) {
          if (error instanceof LocalError) throw error;
          throw new LocalError('LOGIN_VERIFICATION_FAILED', 'The login context could not be verified. No automatic retry or session export occurred.');
        }
        if (verifiedJar) {
          await exchange.settle();
          if (!exchange.verified()) throw new LocalError('LOGIN_NOT_AUTHENTICATED', 'The phone authentication flow did not complete successfully. No session was exported.');
          if (Date.now() >= deadline) throw new LocalError('LOGIN_TIMEOUT', 'The bounded login window expired before session export. No session was exported.');
          const credentialExchange = exchange.result();
          exchange.stop();
          // No storage error may be mistaken for a transient browser/network failure.
          await saveSession(sessionFile, verifiedJar);
          notify(credentialExchange.completionObserved && credentialExchange.cookieIssuedObserved
            ? 'Server-issued sessionid cookie exchange observed; /web_api/me confirmed business success. Credential cookies were saved in OS-protected storage; no values are printed.'
            : 'Existing session verified by /web_api/me business success with sessionid and CSRF context. No complete new cookie exchange is claimed. Credential cookies were saved in OS-protected storage; no values are printed.');
          return { ok: true, authenticated: true, credentialExchange };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, Math.max(1, deadline - Date.now()))));
    }
    throw new LocalError('LOGIN_TIMEOUT', 'Authentication was not confirmed within the bounded login window. No session was exported. Run npm run login and complete normal browser sign-in.');
  } catch (error) {
    if (error instanceof LocalError) throw error;
    throw new LocalError('LOGIN_FAILED', 'The browser login could not complete. Check connectivity and complete normal sign-in; then run npm run login again.');
  } finally {
    exchange?.stop();
    await browser.close().catch(() => {});
  }
}
