import { BASE_URL, WEB_VERSION } from './contract.mjs';
import { LocalError } from './session.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { actionableError } from './errors.mjs';

// Only the protected verification request is programmatic. Sign-in/SMS stays in the human-controlled official page.
export async function verifyBrowserIdentity(context, { csrf, deadline, rateLimiter = createRateLimiter() }) {
  const localFailure = (code, message, options = {}) => {
    const error = new LocalError(code, message);
    error.details = actionableError(code, message, {
      operationId: 'login', httpMethod: 'POST', endpoint: '/web_api/me',
      phase: 'protected-login-verification', context: { sessionExported: false, requestTimeoutMs: 5000 },
      ...options,
    }).details;
    return error;
  };
  const admission = await rateLimiter.acquire({ write: false });
  if (!admission.ok) throw localFailure(admission.code, admission.message, { phase: 'admission', retryAfterMs: admission.retryAfterMs });
  let response, status = null, retryAfter = null, pendingFailure = null, requestAttempted = false;
  try {
    requestAttempted = true;
    response = await context.request.post(`${BASE_URL}/web_api/me`, {
      data: {},
      headers: {
        Accept: 'application/json', 'X-CSRFToken': csrf,
        'CH-Web-Version': WEB_VERSION, 'CH-Web-AppVersion': WEB_VERSION,
        Origin: BASE_URL, Referer: `${BASE_URL}/`,
      },
      maxRedirects: 0, maxRetries: 0,
      timeout: Math.min(5000, Math.max(1, deadline - Date.now())),
    });
    status = response.status();
    const headers = response.headers();
    retryAfter = headers['retry-after'] ?? null;
    if (status === 429) throw new LocalError('UPSTREAM_RATE_LIMITED', 'Login verification was rate-limited. Shared cooldown applies; no automatic retry or SMS resend was performed.');
    if (!response.ok() || !/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(headers['content-type'] ?? '')) throw new LocalError('LOGIN_VERIFICATION_FAILED', 'Protected login verification was rejected or not JSON. Check the official sign-in state before a manual retry; no session was exported.');
    const body = await response.body();
    if (body.length > 2 * 1024 * 1024 || Date.now() >= deadline) throw new LocalError('LOGIN_VERIFICATION_FAILED', 'Protected login verification exceeded its size or time limit. No session was exported.');
    return JSON.parse(body.toString('utf8'));
  } catch (error) {
    pendingFailure = localFailure(error instanceof LocalError ? error.code : 'LOGIN_VERIFICATION_FAILED',
      error instanceof LocalError ? error.message : 'Protected login verification failed. Check connection and official sign-in state before a manual retry; no automatic retry or session export occurred.',
      { httpStatus: status, requestAttempted });
    throw pendingFailure;
  } finally {
    await response?.dispose().catch(() => {});
    const persisted = await admission.lease.finish({ status, retryAfter });
    if (!persisted.ok) throw localFailure('RATE_POLICY_INVALID', 'The shared request policy could not be persisted safely. Repair local policy storage before another request; no session was exported.',
      { phase: 'policy-persistence', httpStatus: status, requestAttempted });
    if (pendingFailure && Number.isSafeInteger(persisted.retryAfterMs)) pendingFailure.details.retryAfterMs = persisted.retryAfterMs;
  }
}
