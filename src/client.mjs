import { BASE_URL, WEB_VERSION, compileContract } from './contract.mjs';
import { LocalError, loadSession, resolveSessionFile, saveSession } from './session.mjs';

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MIN_REQUEST_INTERVAL_MS = 250;
const sessionStates = new Map();
const SENSITIVE_KEY = /cookie|authorization|authentication|(?:^|[_-])auth(?:$|[_-])|credentials|csrf|token|password|secret|verification.?code|api.?key|session.?id/i;

export function redact(value, secrets = []) {
  const redactString = (text) => {
    for (const secret of secrets) {
      if (secret) text = text.replaceAll(secret, '[REDACTED]');
    }
    return text.replace(/\bBearer\s+[^\s,;"'<>]+/gi, 'Bearer [REDACTED]');
  };
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactString(key), SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(item, secrets),
    ]));
  }
  return value;
}

function evidence(operation, id) {
  return {
    operationId: id,
    source: operation?.ai.evidence ?? 'client-derived',
    authenticatedSuccessVerified: false,
    untrustedUpstream: true,
  };
}

function failure(operation, id, code, message, status = null, data = null, details) {
  return {
    ok: false, status, data,
    error: { code, message, ...(details === undefined ? {} : { details }) },
    evidence: evidence(operation, id),
  };
}

export function buildRequest(operation, args) {
  let path = operation.path;
  const query = new URLSearchParams();
  for (const parameter of operation.parameters) {
    const value = args[parameter.name];
    if (value === undefined) continue;
    if (parameter.in === 'path') {
      const text = String(value);
      if (text === '.' || text === '..') throw new LocalError('INVALID_INPUT', 'Path parameters must not be dot segments. Use the identifier from a prior Clubhouse response.');
      path = path.replace(`{${parameter.name}}`, encodeURIComponent(text));
    } else if (parameter.in === 'query') {
      if (Array.isArray(value)) {
        if (parameter.explode === false) query.append(parameter.name, value.join(','));
        else for (const item of value) query.append(parameter.name, String(item));
      } else {
        query.append(parameter.name, String(value));
      }
    }
  }
  if (/[{}]/.test(path) || !path.startsWith('/') || path.startsWith('//') || /[?#\\]/.test(path)) {
    throw new LocalError('UNSAFE_REQUEST', 'The API request path is invalid. Validate the local OpenAPI specification.');
  }
  const url = new URL(path, BASE_URL);
  if (url.origin !== BASE_URL || url.username || url.password) {
    throw new LocalError('UNAPPROVED_HOST', 'Only https://www.clubhouse.com is approved. Validate the local specification.');
  }
  url.search = query.toString();
  return { url, body: operation.method === 'GET' ? undefined : JSON.stringify(args) };
}

async function readBoundedResponse(response, maxBytes) {
  const advertised = response.headers.get('content-length');
  if (advertised && Number(advertised) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new LocalError('RESPONSE_TOO_LARGE', 'The upstream response exceeds the local size limit. Narrow the request or paginate; no truncated success is returned.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new LocalError('RESPONSE_TOO_LARGE', 'The upstream response exceeds the local size limit. Narrow the request or paginate; no truncated success is returned.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function createClient({
  spec,
  operations = spec ? compileContract(spec) : undefined,
  sessionFile = resolveSessionFile(),
  enableWrites = process.env.CLUBHOUSE_ENABLE_WRITES === '1',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  now = Date.now,
} = {}) {
  if (!(operations instanceof Map)) throw new Error('createClient requires a specification or compiled operations.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('Timeout and response size limits must be positive integers.');
  }
  return {
    operations,
    enableWrites,
    async call(id, args = {}) {
      const operation = operations.get(id);
      if (!operation || !operation.ai.expose) {
        return failure(operation, id, 'UNKNOWN_TOOL', 'This operation is not exposed as a tool. Discover available tools with tools/list.');
      }
      if (!operation.ai.readOnly && !enableWrites) {
        return failure(operation, id, 'WRITES_DISABLED', 'Remote writes are disabled. Enable CLUBHOUSE_ENABLE_WRITES=1 locally and restart the service only if you intend this side effect.');
      }
      if (!operation.validate(args)) {
        const details = operation.validate.errors.map(({ instancePath, keyword, message }) => ({ instancePath, keyword, message }));
        return failure(operation, id, 'INVALID_INPUT', 'Arguments do not match the tool schema. Correct the reported fields and try again.', null, null, details);
      }
      let state = sessionStates.get(sessionFile);
      if (!state) {
        state = { busy: false, lastAttempt: -Infinity };
        sessionStates.set(sessionFile, state);
      }
      if (state.busy) return failure(operation, id, 'BUSY', 'Another local call is using this session. Wait for it to finish before trying again; requests are not queued.');
      const elapsed = now() - state.lastAttempt;
      if (elapsed < MIN_REQUEST_INTERVAL_MS) {
        return failure(operation, id, 'RATE_LIMITED', 'The local request spacing policy allows one call per 250 ms. Wait at least 250 ms and try again; this is not an upstream quota.');
      }
      state.busy = true;
      state.lastAttempt = now();
      let status = null;
      let timer;
      try {
        const { url, body } = buildRequest(operation, args);
        const jar = await loadSession(sessionFile);
        const cookies = await jar.getCookies(url.href);
        if (!cookies.length) throw new LocalError('SESSION_EXPIRED', 'No applicable unexpired cookies remain. Run npm run login, then try again.');
        const secrets = (await jar.serialize()).cookies.map((cookie) => cookie.value).filter(Boolean);
        const headers = {
          Accept: 'application/json',
          Cookie: await jar.getCookieString(url.href),
          'CH-Web-Version': WEB_VERSION,
          'CH-Web-AppVersion': WEB_VERSION,
          Origin: BASE_URL,
          Referer: `${BASE_URL}/`,
        };
        const csrf = cookies.find((cookie) => cookie.key === 'csrftoken');
        if (csrf) headers['X-CSRFToken'] = csrf.value;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (operation.method !== 'GET' && !csrf) {
          throw new LocalError('SESSION_CSRF_MISSING', 'The local session has no applicable CSRF cookie. Run npm run login to refresh it.');
        }
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), timeoutMs);
        let response;
        try {
          response = await fetchImpl(url.href, {
            method: operation.method, headers, body, redirect: 'manual', signal: controller.signal,
          });
        } catch {
          if (controller.signal.aborted) throw new LocalError('REQUEST_TIMEOUT', 'The upstream request timed out. Read calls may be retried manually; verify remote state before repeating a write.');
          throw new LocalError('NETWORK_ERROR', 'The upstream request failed. Check connectivity; verify remote state before manually repeating a write.');
        }
        status = response.status;
        if (status >= 300 && status < 400) {
          await response.body?.cancel().catch(() => {});
          throw new LocalError('REDIRECT_BLOCKED', 'The upstream returned a redirect. It was not followed and no cookies were sent to its target. Run npm run status or refresh login before trying again.');
        }
        const setCookies = response.headers.getSetCookie?.() ?? [];
        if (setCookies.length) {
          for (const header of setCookies) {
            try {
              const cookie = await jar.setCookie(header, url.href);
              if (cookie?.value) secrets.push(cookie.value);
            } catch {
              throw new LocalError('COOKIE_UPDATE_FAILED', 'An upstream cookie update was invalid. Run npm run login; verify remote state before repeating a write.');
            }
          }
          await saveSession(sessionFile, jar);
        }
        let text;
        try {
          text = await readBoundedResponse(response, maxResponseBytes);
        } catch (error) {
          if (error instanceof LocalError) throw error;
          if (controller.signal.aborted) throw new LocalError('REQUEST_TIMEOUT', 'The upstream response timed out. Verify remote state before manually repeating a write.');
          throw new LocalError('RESPONSE_READ_FAILED', 'The upstream response could not be read. Verify remote state before manually repeating a write.');
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (!/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType)) {
          throw new LocalError('UPSTREAM_NON_JSON', 'The upstream did not return JSON. Run npm run status, check service availability, or refresh login. The response body is not exposed.');
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch {
          throw new LocalError('UPSTREAM_INVALID_JSON', 'The upstream returned invalid JSON. Check service availability; verify state before repeating a write.');
        }
        const data = redact(parsed, secrets);
        if (!response.ok) {
          if (status === 401 || status === 403) {
            return failure(operation, id, 'AUTHENTICATION_REQUIRED', 'The upstream rejected authentication or permission. Run npm run login, then npm run status; check access to the requested object.', status, data);
          }
          return failure(operation, id, status === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_HTTP_ERROR',
            status === 429 ? 'The upstream rate-limited this call. Wait before retrying manually; no automatic retry was performed.' : 'The upstream rejected this call. Inspect the untrusted response data and correct the request; verify remote state before repeating a write.', status, data);
        }
        if (parsed && typeof parsed === 'object' && parsed.success === false) {
          return failure(operation, id, 'UPSTREAM_BUSINESS_ERROR',
            'The upstream explicitly reported success:false. Inspect the untrusted response data; do not report the action as completed or automatically repeat a write.', status, data);
        }
        return { ok: true, status, data, error: null, evidence: evidence(operation, id) };
      } catch (error) {
        if (error instanceof LocalError) return failure(operation, id, error.code, error.message, status);
        return failure(operation, id, 'CLIENT_ERROR', 'The local client could not complete the request. Validate the specification and refresh local login; verify remote state before repeating a write.', status);
      } finally {
        clearTimeout(timer);
        state.busy = false;
      }
    },
  };
}
