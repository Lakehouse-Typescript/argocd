/**
 * Error types thrown by argocd.
 *
 * Every error carries a stable string {@link ArgoError.code}, so callers can branch on the code instead of
 * matching message text.
 */

/** Stable, machine-readable error codes. */
export type ArgoErrorCode =
  | 'ABORTED'
  | 'ALREADY_EXISTS'
  | 'APPLICATION_INVALID'
  | 'COMPARISON_FAILED'
  | 'CONFIG_INVALID'
  | 'CONFLICT'
  | 'EXPRESSION_INVALID'
  | 'FAILED_PRECONDITION'
  | 'GIT_FAILED'
  | 'INTERNAL'
  | 'INVALID_ARGUMENT'
  | 'JSONNET_FAILED'
  | 'KUBERNETES_API'
  | 'LUA_FAILED'
  | 'MANIFEST_GENERATION_FAILED'
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'SYNC_FAILED'
  | 'TEMPLATE_FAILED'
  | 'TIMEOUT'
  | 'UNAUTHENTICATED'
  | 'UNAVAILABLE'
  | 'UNIMPLEMENTED'
  | 'YAML_INVALID';

/** Base class of every error thrown by this package. */
export class ArgoError extends Error {
  /** Stable, machine-readable code. */
  readonly code: ArgoErrorCode;

  constructor(code: ArgoErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArgoError';
    this.code = code;
  }
}

/** True when `value` is an {@link ArgoError}, optionally with one of the given codes. */
export function isArgoError<Code extends ArgoErrorCode>(
  value: unknown,
  code: Code,
  ...others: Code[]
): value is ArgoError & { readonly code: Code };
export function isArgoError(value: unknown, ...codes: ArgoErrorCode[]): value is ArgoError;
export function isArgoError(value: unknown, ...codes: ArgoErrorCode[]): value is ArgoError {
  return value instanceof ArgoError && (codes.length === 0 || codes.includes(value.code));
}

/** The message of any thrown value. */
export function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** An error with `context: ` put before the message of `cause`. Keeps the code of the cause. */
export function wrapError(context: string, cause: unknown): ArgoError {
  const code = cause instanceof ArgoError ? cause.code : 'INTERNAL';
  return new ArgoError(code, `${context}: ${errorMessage(cause)}`, { cause });
}

/** Waits for some work and puts `context: ` before the message of its error. */
export async function withContext<T>(context: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw wrapError(context, error);
  }
}
