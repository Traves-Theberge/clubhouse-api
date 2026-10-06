export type RemoteOutcome = 'not_attempted' | 'unknown' | 'read_not_completed' | 'not_published' | 'not_applicable';

/** Only sanitized, locally trusted diagnostic fields may cross this boundary. */
export interface RuntimeDiagnostics {
  component?: string;
  phase?: string;
  reason?: string;
  browserError?: 'NotAllowedError' | 'NotFoundError' | 'NotReadableError' | 'NotSupportedError' | 'EncodingError' | 'AbortError';
  sdkCode?: 'PERMISSION_DENIED' | 'DEVICE_NOT_FOUND' | 'NOT_READABLE' | 'UID_CONFLICT' | 'TOKEN_EXPIRE' | 'NETWORK_ERROR' | 'NETWORK_TIMEOUT' | 'NOT_SUPPORTED';
  maxDurationMs?: number;
  decodedDurationMs?: number;
}

export interface ValidationIssue {
  instancePath?: string;
  keyword?: string;
  message?: string;
  constraints?: Record<string, unknown>;
  unexpectedField?: string;
}

export interface ActionableErrorDetails {
  operationId: string | null;
  phase: string;
  httpStatus: number | null;
  requestAttempted: boolean;
  remoteOutcome: RemoteOutcome;
  mutationMayHaveCompleted: boolean;
  automaticRetry: false;
  retryAfterMs: number | null;
  recovery: string[];
  requestedTool?: string;
  httpMethod?: string;
  endpoint?: string;
  validationIssues?: ValidationIssue[];
  context?: Record<string, unknown>;
  runtimeDiagnostics?: RuntimeDiagnostics;
}

export interface ActionableError {
  code: string;
  message: string;
  details: ActionableErrorDetails;
}

export interface ApiEvidence {
  operationId: string;
  source: 'client-derived' | 'live-unauthenticated';
  authenticatedSuccessVerified: false;
  untrustedUpstream: true;
}

interface ApiResultFields<T> {
  status: number | null;
  data: T | null;
  evidence?: ApiEvidence;
}

export type ApiEnvelope<T = unknown> = ApiResultFields<T> & (
  | { ok: true; error: null }
  | { ok: false; error: ActionableError }
);

/** Canonical JSON-object boundary guard for dynamic upstream/schema data. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
