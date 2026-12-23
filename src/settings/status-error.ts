/** Errors the original creates as gRPC statuses: clients see their code, and other messages quote it. */
import { ArgoError, type ArgoErrorCode, errorMessage } from '../errors.ts';

const CODES = {
  AlreadyExists: 'ALREADY_EXISTS',
  Canceled: 'ABORTED',
  DeadlineExceeded: 'TIMEOUT',
  FailedPrecondition: 'FAILED_PRECONDITION',
  Internal: 'INTERNAL',
  InvalidArgument: 'INVALID_ARGUMENT',
  NotFound: 'NOT_FOUND',
  OutOfRange: 'INVALID_ARGUMENT',
  PermissionDenied: 'PERMISSION_DENIED',
  Unauthenticated: 'UNAUTHENTICATED',
  Unknown: 'INTERNAL',
} as const satisfies Record<string, ArgoErrorCode>;

/** The gRPC codes in use, named as in Go. */
export type StatusName = keyof typeof CODES;

/** An error with a gRPC status. The API answers with exactly this status and message. */
export class StatusError extends ArgoError {
  /** Name of the gRPC code. */
  readonly status: StatusName;

  constructor(status: StatusName, message: string, options?: ErrorOptions) {
    super(CODES[status], message, options);
    this.name = 'StatusError';
    this.status = status;
  }
}

/** The text of an error when it is part of another message: a status then names its code. */
export const causeText = (cause: unknown): string =>
  cause instanceof StatusError
    ? `rpc error: code = ${cause.status} desc = ${cause.message}`
    : errorMessage(cause);

/** An error with `context: ` before the text of `cause`. Keeps the code of the cause. */
export function wrapCause(context: string, cause: unknown): ArgoError {
  const code = cause instanceof ArgoError ? cause.code : 'INTERNAL';
  return new ArgoError(code, `${context}: ${causeText(cause)}`, { cause });
}
