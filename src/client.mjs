import { BASE_URL, WEB_VERSION, compileContract } from './contract.mjs';
import { LocalError, loadSession, resolveSessionFile, saveSession } from './session.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { actionableError } from './errors.mjs';

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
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

function collectResponseSecrets(value, secrets) {
  const found = new Set(secrets);
  const pending = [[value, false]];
  while (pending.length) {
    const [item, protectedValue] = pending.pop();
    if (typeof item === 'string') {
      if (protectedValue && item && !found.has(item)) { found.add(item); secrets.push(item); }
    } else if (Array.isArray(item)) {
      for (const child of item) pending.push([child, protectedValue]);
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) pending.push([child, protectedValue || SENSITIVE_KEY.test(key)]);
    }
  }
}

function evidence(operation, id) {
  return {
    operationId: operation ? id : 'unknown_tool',
    source: operation?.ai.evidence ?? 'client-derived',
    authenticatedSuccessVerified: false,
    untrustedUpstream: true,
  };
}

function failure(operation, id, code, message, status = null, data = null, details, requestContext = {}) {
  return {
    ok: false, status, data,
    error: actionableError(code, message, {
      operationId: operation ? id : null, httpStatus: status, httpMethod: operation?.method, endpoint: operation?.path,
      mutatesRemote: operation ? !operation.ai.readOnly : false,
      ...(Array.isArray(details) ? { validationIssues: details } : details), ...requestContext,
    }),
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
  let body;
  if (operation.method !== 'GET') {
    const parameterNames = new Set(operation.parameters.map(({ name }) => name));
    body = JSON.stringify(parameterNames.size
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !parameterNames.has(name)))
      : args);
  }
  return { url, body };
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
  rateLimiter = createRateLimiter({ now }),
  onPrivateResult,
} = {}) {
  if (!(operations instanceof Map)) throw new Error('createClient requires a specification or compiled operations.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('Timeout and response size limits must be positive integers.');
  }
  if (onPrivateResult !== undefined && typeof onPrivateResult !== 'function') throw new Error('Private result handler must be a trusted function.');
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
        const validationIssues = operation.validate.errors.map(({ instancePath, keyword, message, params }) => ({
          instancePath, keyword, message,
          constraints: Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'additionalProperty')),
          ...(params.additionalProperty ? { unexpectedField: /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(params.additionalProperty) && !SENSITIVE_KEY.test(params.additionalProperty) ? params.additionalProperty : '[unsupported field name withheld]' } : {}),
        }));
        return failure(operation, id, 'INVALID_INPUT', 'Arguments do not match the advertised input schema. Inspect the field constraints and supported fields; no HTTP request was attempted.', null, null,
          { phase: 'validation', validationIssues, context: { supportedFields: Object.keys(operation.inputSchema.properties ?? {}) } });
      }
      const admission = await rateLimiter.acquire({ write: !operation.ai.readOnly });
      if (!admission.ok) {
        return failure(operation, id, admission.code, admission.message, null, null,
          { phase: 'admission', retryAfterMs: admission.retryAfterMs });
      }
      let status = null;
      let timer;
      let retryAfter = null;
      let phase = 'request-construction', requestAttempted = false, pendingFailure = null;
      let responseFormat = null;
      const fail = (code, message, data = null) => {
        pendingFailure = failure(operation, id, code, message, status, data, undefined, {
          phase, requestAttempted, context: { requestTimeoutMs: timeoutMs, maxResponseBytes, responseFormat },
        });
        return pendingFailure;
      };
      try {
        const { url, body } = buildRequest(operation, args);
        phase = 'session';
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
          phase = 'http-request'; requestAttempted = true;
          response = await fetchImpl(url.href, {
            method: operation.method, headers, body, redirect: 'manual', signal: controller.signal,
          });
        } catch {
          if (controller.signal.aborted) throw new LocalError('REQUEST_TIMEOUT', 'The upstream request timed out. Read calls may be retried manually; verify remote state before repeating a write.');
          throw new LocalError('NETWORK_ERROR', 'The upstream request failed. Check connectivity; verify remote state before manually repeating a write.');
        }
        status = response.status;
        phase = 'response';
        retryAfter = response.headers.get('retry-after');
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
        responseFormat = /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType) ? 'json' : 'non-json';
        if (responseFormat !== 'json') {
          if (status === 429) {
            throw new LocalError('UPSTREAM_RATE_LIMITED', 'The upstream rate-limited this call. Shared cooldown applies even without JSON; no automatic retry was performed.');
          }
          throw new LocalError('UPSTREAM_NON_JSON', 'The upstream did not return JSON. Check service availability; a Retry-After cooldown may apply. The response body is not exposed.');
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch {
          throw new LocalError('UPSTREAM_INVALID_JSON', 'The upstream returned invalid JSON. Check service availability; verify state before repeating a write.');
        }
        collectResponseSecrets(parsed, secrets);
        const data = redact(parsed, secrets);
        if (!response.ok) {
          if (status === 401 || status === 403) {
            return fail('AUTHENTICATION_REQUIRED', status === 403
              ? 'HTTP403: Clubhouse denied access or account role for this object. Check visibility and permissions first; a fresh login does not grant access.'
              : 'HTTP401: Clubhouse rejected the protected session. Verify local session status and refresh authentication locally when expired.', data);
          }
          return fail(status === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_HTTP_ERROR',
            status === 429 ? 'HTTP429: Clubhouse rate-limited this call. The shared cooldown is persisted; inspect retryAfterMs before any manual attempt.' : 'Clubhouse rejected this HTTP call. Inspect httpStatus and untrusted redacted server data; verify remote state before repeating a mutation.', data);
        }
        if (parsed && typeof parsed === 'object' && parsed.success === false) {
          return fail('UPSTREAM_BUSINESS_ERROR',
            'HTTP succeeded but Clubhouse returned success:false. The requested action is not confirmed; inspect the untrusted redacted error_message and recovery steps.', data);
        }
        if (onPrivateResult && ['join_channel', 'become_speaker'].includes(id)) {
          await onPrivateResult(id, parsed);
        }
        return { ok: true, status, data, error: null, evidence: evidence(operation, id) };
      } catch (error) {
        if (error instanceof LocalError) return fail(error.code, error.message);
        return fail('CLIENT_ERROR', 'The local client could not complete this operation. Private exception text is withheld; inspect phase, requestAttempted and recovery steps before acting.');
      } finally {
        clearTimeout(timer);
        const persisted = await admission.lease.finish({ status, retryAfter });
        if (!persisted.ok) {
          phase = 'policy-persistence';
          return fail('RATE_POLICY_INVALID',
            'The shared request outcome could not be safely persisted. Inspect requestAttempted and mutationMayHaveCompleted; stop and repair policy storage. Do not repeat a mutation blindly.');
        }
        if (pendingFailure && Number.isSafeInteger(persisted.retryAfterMs)) pendingFailure.error.details.retryAfterMs = persisted.retryAfterMs;
      }
    },
  };
}
