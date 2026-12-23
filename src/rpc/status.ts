/** gRPC status codes, and how they relate to the errors of this package. */
import { KubernetesApiError } from '../cluster/api-error.ts';
import { ArgoError, type ArgoErrorCode, errorMessage } from '../errors.ts';
import { StatusError } from '../settings/status-error.ts';
import { DELIMITED, readFields, VARINT, WireWriter } from './wire.ts';

/** The status codes of gRPC by the names that Go gives them. */
export const Status = {
  OK: 0,
  Canceled: 1,
  Unknown: 2,
  InvalidArgument: 3,
  DeadlineExceeded: 4,
  NotFound: 5,
  AlreadyExists: 6,
  PermissionDenied: 7,
  ResourceExhausted: 8,
  FailedPrecondition: 9,
  Aborted: 10,
  OutOfRange: 11,
  Unimplemented: 12,
  Internal: 13,
  Unavailable: 14,
  DataLoss: 15,
  Unauthenticated: 16,
} as const;

const NAMES = Object.keys(Status);

/** The name that Go prints for a code. */
export const statusName = (code: number): string => NAMES[code] ?? `Code(${code})`;

/** A `google.protobuf.Any`: extra data of a status. */
export interface StatusDetail {
  /** Such as `type.googleapis.com/google.rpc.ErrorInfo`. */
  readonly typeUrl: string;
  readonly value: Uint8Array;
}

/** What a gRPC server answers at the end of a call. */
export interface CallStatus {
  readonly code: number;
  readonly message: string;
  readonly details: readonly StatusDetail[];
}

const ERROR_CODES: Readonly<Record<number, ArgoErrorCode>> = {
  [Status.Canceled]: 'ABORTED',
  [Status.InvalidArgument]: 'INVALID_ARGUMENT',
  [Status.DeadlineExceeded]: 'TIMEOUT',
  [Status.NotFound]: 'NOT_FOUND',
  [Status.AlreadyExists]: 'ALREADY_EXISTS',
  [Status.PermissionDenied]: 'PERMISSION_DENIED',
  [Status.ResourceExhausted]: 'UNAVAILABLE',
  [Status.FailedPrecondition]: 'FAILED_PRECONDITION',
  [Status.Aborted]: 'CONFLICT',
  [Status.OutOfRange]: 'INVALID_ARGUMENT',
  [Status.Unimplemented]: 'UNIMPLEMENTED',
  [Status.Unavailable]: 'UNAVAILABLE',
  [Status.Unauthenticated]: 'UNAUTHENTICATED',
};

/** Options of {@link RpcError}. */
export interface RpcErrorOptions extends ErrorOptions {
  details?: readonly StatusDetail[];
}

/**
 * A gRPC status as an error. Clients throw it, and services throw it to choose the status themselves.
 *
 * `message` has the form that Go prints, `rpc error: code = NotFound desc = …`, because other messages quote it. The
 * text without that start is {@link description}, and that is what a client gets.
 */
export class RpcError extends ArgoError {
  /** The gRPC status code, see {@link Status}. */
  readonly status: number;
  /** The message without the code. */
  readonly description: string;
  readonly details: readonly StatusDetail[];

  constructor(status: number, description: string, options: RpcErrorOptions = {}) {
    super(
      ERROR_CODES[status] ?? 'INTERNAL',
      `rpc error: code = ${statusName(status)} desc = ${description}`,
      options,
    );
    this.name = 'RpcError';
    this.status = status;
    this.description = description;
    this.details = options.details ?? [];
  }
}

const STATUS_OF_CODE: Partial<Record<ArgoErrorCode, number>> = {
  ABORTED: Status.Canceled,
  ALREADY_EXISTS: Status.AlreadyExists,
  CONFLICT: Status.Aborted,
  FAILED_PRECONDITION: Status.FailedPrecondition,
  INTERNAL: Status.Internal,
  INVALID_ARGUMENT: Status.InvalidArgument,
  NOT_FOUND: Status.NotFound,
  PERMISSION_DENIED: Status.PermissionDenied,
  TIMEOUT: Status.DeadlineExceeded,
  UNAUTHENTICATED: Status.Unauthenticated,
  UNAVAILABLE: Status.Unavailable,
  UNIMPLEMENTED: Status.Unimplemented,
};

/**
 * The status for anything that a service has thrown.
 *
 * A status that is somewhere in the chain of causes gives the code, as in Go. Other errors get the code that fits
 * their {@link ArgoError.code}; those of tools and settings have none and become `Unknown`. An error that is no
 * `ArgoError` is a bug and becomes `Internal`, like a panic in the original.
 */
export function statusOf(error: unknown): CallStatus {
  if (error instanceof RpcError) return ofRpcError(error, error.description);
  if (error instanceof StatusError)
    return { code: Status[error.status], message: error.message, details: [] };
  const inner = statusCause(error);
  if (inner !== undefined) return { ...inner, message: errorMessage(error) };
  if (error instanceof ArgoError)
    return { code: STATUS_OF_CODE[error.code] ?? Status.Unknown, message: error.message, details: [] };
  return { code: Status.Internal, message: errorMessage(error), details: [] };
}

/**
 * Like {@link statusOf}, but an error without a status of its own becomes `Unknown`, whatever its code is. The original
 * does that; clients retry some of the other codes. A service that wants a code throws an {@link RpcError} or a
 * `StatusError`.
 */
export function goStatusOf(error: unknown): CallStatus {
  const status = statusOf(error);
  // An error that is no `ArgoError` is a bug.
  if (hasStatusCause(error) || !(error instanceof ArgoError) || hasEnded(error)) return status;
  return { ...status, code: Status.Unknown };
}

/** Go recognizes a context that has ended, but not a child process that took too long. */
const hasEnded = ({ code, message }: ArgoError): boolean =>
  code === 'ABORTED' || (code === 'TIMEOUT' && message.includes('context deadline exceeded'));

const ofRpcError = ({ status, details }: RpcError, message: string): CallStatus => ({
  // A handler cannot fail with OK.
  code: status === Status.OK ? Status.Unknown : status,
  message,
  details,
});

/** Longest chain of causes that is followed. */
const MAX_CAUSES = 50;

/** Whether an error or one that led to it has a status of its own. */
export const hasStatusCause = (error: unknown): boolean => statusCause(error) !== undefined;

/** The first status in the chain of causes. */
function statusCause(error: unknown): CallStatus | undefined {
  let current = error;
  for (let i = 0; i < MAX_CAUSES && current instanceof Error; i++) {
    if (current instanceof RpcError) return ofRpcError(current, current.description);
    if (current instanceof StatusError)
      return { code: Status[current.status], message: current.message, details: [] };
    current = current.cause;
  }
  return undefined;
}

const KUBERNETES_REASONS: Readonly<Record<string, number>> = {
  NotFound: Status.NotFound,
  AlreadyExists: Status.AlreadyExists,
  Invalid: Status.InvalidArgument,
  MethodNotAllowed: Status.Unimplemented,
  ServiceUnavailable: Status.Unavailable,
  BadRequest: Status.FailedPrecondition,
  Unauthorized: Status.Unauthenticated,
  Forbidden: Status.PermissionDenied,
  Timeout: Status.DeadlineExceeded,
  ServerTimeout: Status.Unavailable,
  Conflict: Status.Aborted,
  TooManyRequests: Status.ResourceExhausted,
  InternalError: Status.Internal,
};

/**
 * The error that the API server gives to clients: errors of the Kubernetes API get the code that fits their reason, a
 * status inside another error replaces it, and a missing Git repository is `NotFound`.
 */
export function apiServerError(error: unknown): unknown {
  let current: unknown = error;
  for (let i = 0; i < MAX_CAUSES && current instanceof Error; i++) {
    if (current instanceof KubernetesApiError) {
      const code = KUBERNETES_REASONS[current.reason];
      if (code !== undefined) return new RpcError(code, errorMessage(error), { cause: error });
    }
    current = current.cause;
  }
  const inner = statusCause(error);
  const message = inner?.message ?? errorMessage(error);
  if (message === 'repository not found') return new RpcError(Status.NotFound, message, { cause: error });
  return inner === undefined ? error : new RpcError(inner.code, message, { cause: error });
}

// ---------------------------------------------------------------------------------------------------------------
// Headers

/** Encodes a message for the header `grpc-message`. */
export const escapeMessage = (message: string): string =>
  [...message]
    .map((char) => (char >= ' ' && char <= '~' && char !== '%' ? char : percentEncode(char)))
    .join('');

const percentEncode = (char: string): string =>
  [...Buffer.from(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');

/** Decodes the header `grpc-message`. Broken escapes stay as they are. */
export function unescapeMessage(text: string): string {
  if (!text.includes('%')) return text;
  const bytes: number[] = [];
  const raw = Buffer.from(text);
  for (let i = 0; i < raw.length; i++) {
    const digits = raw[i] === 0x25 ? raw.toString('latin1', i + 1, i + 3) : '';
    const isEscape = /^[0-9a-fA-F]{2}$/.test(digits);
    bytes.push(isEscape ? Number.parseInt(digits, 16) : (raw[i] ?? 0));
    if (isEscape) i += 2;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Encodes a status as `google.rpc.Status` for the header `grpc-status-details-bin`. */
export function encodeStatus({ code, message, details }: CallStatus): string {
  const writer = new WireWriter(256);
  for (const { typeUrl, value } of details.toReversed())
    writer.messageField(3, () => {
      writer.bytes(value);
      writer.tag(2, DELIMITED);
      writer.textField(1, typeUrl);
    });
  if (message !== '') writer.textField(2, message);
  writer.integer(code);
  writer.tag(1, VARINT);
  return writer.finish().toString('base64').replace(/=+$/, '');
}

/** Reads the details from the header `grpc-status-details-bin`. Throws INVALID_ARGUMENT. */
export function decodeDetails(header: string): StatusDetail[] {
  const details: StatusDetail[] = [];
  readFields(Buffer.from(header, 'base64'), 'Status', (number, reader) => {
    if (number !== 3) return false;
    const detail: { typeUrl: string; value: Uint8Array } = { typeUrl: '', value: new Uint8Array() };
    readFields(reader.bytes(), 'Any', (inner, part) => {
      if (inner === 1) detail.typeUrl = part.text();
      else if (inner === 2) detail.value = new Uint8Array(part.bytes());
      return inner === 1 || inner === 2;
    });
    details.push(detail);
    return true;
  });
  return details;
}
