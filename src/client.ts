import { BASE_URL, WEB_VERSION, compileContract } from './contract.js';
import type { CompiledOperation, OpenApiSpecification, OperationsMap } from './contract.js';
export { loadSpecification } from './contract.js';
import { LocalError, loadSession, resolveSessionFile, saveSession } from './session.js';
import { createRateLimiter } from './rate-limit.js';
import type { RateLimiter } from './rate-limit.js';
import { actionableError } from './errors.js';
import type { ActionableErrorOptions } from './errors.js';
import { isJsonObject } from './api-types.js';
import type { ActionableError, ApiEnvelope, ApiEvidence, ValidationIssue } from './api-types.js';

export interface HttpRequestInit extends RequestInit {
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: 'manual';
  signal: AbortSignal;
}

export interface ClientOptions {
  spec?: OpenApiSpecification;
  operations?: OperationsMap;
  sessionFile?: string;
  enableWrites?: boolean;
  fetchImpl?: (url: string, init: HttpRequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  now?: () => number;
  rateLimiter?: RateLimiter;
  onPrivateResult?: (id: string, data: unknown) => void | Promise<void>;
}
/** Native client construction requires a contract; adapters may reuse ClientOptions as overrides. */
export type ClientConfiguration = ClientOptions & (
  | { spec: OpenApiSpecification }
  | { operations: OperationsMap }
);
export interface ApiClient {
  operations: OperationsMap;
  enableWrites: boolean;
  call(id: string, args?: unknown): Promise<ApiEnvelope>;
}
type FailureEnvelope = ApiEnvelope & { error: ActionableError };

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SENSITIVE_KEY = /cookie|authorization|authentication|(?:^|[_-])auth(?:$|[_-])|credentials|csrf|token|password|secret|verification.?code|api.?key|session.?id/i;

export function redact(value: unknown, secrets: readonly string[] = []): unknown {
  const redactString = (text: string): string => {
    for (const secret of secrets) {
      if (secret) text = text.replaceAll(secret, '[REDACTED]');
    }
    return text.replace(/\bBearer\s+[^\s,;"'<>]+/gi, 'Bearer [REDACTED]');
  };
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item: unknown) => redact(item, secrets));
  if (isJsonObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactString(key), SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(item, secrets),
    ]));
  }
  return value;
}

function collectResponseSecrets(value: unknown, secrets: string[]): void {
  const found = new Set(secrets);
  const pending: [unknown, boolean][] = [[value, false]];
  while (pending.length) {
    const [item, protectedValue] = pending.pop()!;
    if (typeof item === 'string') {
      if (protectedValue && item && !found.has(item)) { found.add(item); secrets.push(item); }
    } else if (Array.isArray(item)) {
      for (const child of item) pending.push([child, protectedValue]);
    } else if (isJsonObject(item)) {
      for (const [key, child] of Object.entries(item)) pending.push([child, protectedValue || SENSITIVE_KEY.test(key)]);
    }
  }
}

function evidence(operation: CompiledOperation | undefined, id: string): ApiEvidence {
  return {
    operationId: operation ? id : 'unknown_tool',
    source: operation?.ai.evidence ?? 'client-derived',
    authenticatedSuccessVerified: false,
    untrustedUpstream: true,
  };
}

function failure(operation: CompiledOperation | undefined, id: string, code: string, message: string, status: number | null = null, data: unknown = null, details?: ActionableErrorOptions | ValidationIssue[], requestContext: ActionableErrorOptions = {}): FailureEnvelope {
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

export function buildRequest(operation: CompiledOperation, args: Record<string, unknown>): { url: URL; body: string | undefined } {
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
  let body: string | undefined;
  if (operation.method !== 'GET') {
    const parameterNames = new Set(operation.parameters.map(({ name }) => name));
    body = JSON.stringify(parameterNames.size
      ? Object.fromEntries(Object.entries(args).filter(([name]) => !parameterNames.has(name)))
      : args);
  }
  return { url, body };
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const advertised = response.headers.get('content-length');
  if (advertised && Number(advertised) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new LocalError('RESPONSE_TOO_LARGE', 'The upstream response exceeds the local size limit. Narrow the request or paginate; no truncated success is returned.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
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
}: ClientConfiguration): ApiClient {
  if (!(operations instanceof Map)) throw new Error('createClient requires a specification or compiled operations.');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('Timeout and response size limits must be positive integers.');
  }
  if (onPrivateResult !== undefined && typeof onPrivateResult !== 'function') throw new Error('Private result handler must be a trusted function.');
  return {
    operations,
    enableWrites,
    async call(id: string, args: unknown = {}): Promise<ApiEnvelope> {
      const operation = operations.get(id);
      if (!operation || !operation.ai.expose) {
        return failure(operation, id, 'UNKNOWN_TOOL', 'This operation is not exposed as a tool. Discover available tools with tools/list.');
      }
      if (!operation.ai.readOnly && !enableWrites) {
        return failure(operation, id, 'WRITES_DISABLED', 'Remote writes are disabled. Enable CLUBHOUSE_ENABLE_WRITES=1 locally and restart the service only if you intend this side effect.');
      }
      if (!operation.validate(args)) {
        const validationIssues = (operation.validate.errors ?? []).map(({ instancePath, keyword, message, params }) => ({
          instancePath, keyword, message,
          constraints: Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'additionalProperty')),
          ...(typeof params.additionalProperty === 'string' && params.additionalProperty ? { unexpectedField: /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(params.additionalProperty) && !SENSITIVE_KEY.test(params.additionalProperty) ? params.additionalProperty : '[unsupported field name withheld]' } : {}),
        }));
        return failure(operation, id, 'INVALID_INPUT', 'Arguments do not match the advertised input schema. Inspect the field constraints and supported fields; no HTTP request was attempted.', null, null,
          { phase: 'validation', validationIssues, context: { supportedFields: Object.keys(operation.inputSchema.properties ?? {}) } });
      }
      const admission = await rateLimiter.acquire({ write: !operation.ai.readOnly });
      if (!admission.ok) {
        return failure(operation, id, admission.code, admission.message, null, null,
          { phase: 'admission', retryAfterMs: admission.retryAfterMs });
      }
      let status: number | null = null;
      let timer: NodeJS.Timeout | undefined;
      let retryAfter: string | null = null;
      let phase = 'request-construction', requestAttempted = false;
      let pendingFailure: FailureEnvelope | null = null;
      let responseFormat: 'json' | 'non-json' | null = null;
      const fail = (code: string, message: string, data: unknown = null): FailureEnvelope => {
        const result = failure(operation, id, code, message, status, data, undefined, {
          phase, requestAttempted, context: { requestTimeoutMs: timeoutMs, maxResponseBytes, responseFormat },
        });
        pendingFailure = result;
        return result;
      };
      try {
        const { url, body } = buildRequest(operation, args);
        phase = 'session';
        const jar = await loadSession(sessionFile);
        const cookies = await jar.getCookies(url.href);
        if (!cookies.length) throw new LocalError('SESSION_EXPIRED', 'No applicable unexpired cookies remain. Run npm run login, then try again.');
        const secrets = (await jar.serialize()).cookies.map((cookie) => cookie.value).filter((value): value is string => typeof value === 'string' && Boolean(value));
        const headers: Record<string, string> = {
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
        let response: Response;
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
        let text: string;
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
        let parsed: unknown;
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
        if (isJsonObject(parsed) && parsed.success === false) {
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
        // fail() captures and assigns this result before the finally block runs.
        const completedFailure = pendingFailure as FailureEnvelope | null;
        if (completedFailure && Number.isSafeInteger(persisted.retryAfterMs)) completedFailure.error.details.retryAfterMs = persisted.retryAfterMs;
      }
    },
  };
}
