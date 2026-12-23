/** Errors answered by the API server, with the messages client-go gives them. */
import { ArgoError, type ArgoErrorCode, isArgoError } from '../errors.ts';
import {
  getArray,
  getNumber,
  getObject,
  getString,
  isObject,
  type JsonObject,
  parseJson,
} from '../json/index.ts';

const CODES: Readonly<Record<number, ArgoErrorCode>> = {
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
};

const TRANSIENT_TEXTS = [
  'net/http: TLS handshake timeout',
  'i/o timeout',
  'connection timed out',
  'connection reset by peer',
  'http2: server sent GOAWAY and closed the connection',
];
const TRANSIENT_REASONS = [
  'InternalError',
  'Invalid',
  'TooManyRequests',
  'ServerTimeout',
  'ServiceUnavailable',
  'Timeout',
];

/** A failure reported by the API server. `code` tells apart the common cases, `reason` all of them. */
export class KubernetesApiError extends ArgoError {
  /** HTTP status code. */
  readonly statusCode: number;
  /** Machine-readable reason such as `NotFound`, `AlreadyExists`, `Invalid` or `Expired`. */
  readonly reason: string;
  /** Group, kind, name and causes, if the server named them. */
  readonly details: JsonObject;

  constructor(message: string, statusCode: number, reason: string, details: JsonObject = {}) {
    super(CODES[statusCode] ?? 'KUBERNETES_API', message);
    this.name = 'KubernetesApiError';
    this.statusCode = statusCode;
    this.reason = reason;
    this.details = details;
  }

  /** Seconds the server asks to wait before another attempt; 0 when it does not say. */
  get retryAfterSeconds(): number {
    return getNumber(this.details, 'retryAfterSeconds') ?? 0;
  }
}

/** True for an API error with one of the given reasons. */
export const hasReason = (error: unknown, ...reasons: string[]): error is KubernetesApiError =>
  error instanceof KubernetesApiError && reasons.includes(error.reason);

/** True when a resource version, or the token of a chunked list, is too old for the server (status 410). */
export const isExpired = (error: unknown): error is KubernetesApiError =>
  error instanceof KubernetesApiError && (error.statusCode === 410 || hasReason(error, 'Expired', 'Gone'));

/** True for failures that may go away, so that another attempt makes sense. */
export function isTransient(error: unknown): boolean {
  if (isArgoError(error, 'UNAVAILABLE')) return true;
  if (!(error instanceof KubernetesApiError)) return false;
  const { statusCode, message, details } = error;
  const isUnexpected = getArray(details, 'causes').some(
    (cause) => getString(cause, 'reason') === 'UnexpectedServerResponse',
  );
  return (
    isUnexpected ||
    statusCode === 429 ||
    hasReason(error, ...TRANSIENT_REASONS) ||
    TRANSIENT_TEXTS.some((text) => message.includes(text)) ||
    (hasReason(error, 'Forbidden') && message.includes('exceeded quota')) ||
    (hasReason(error, 'Conflict') && message.includes('Operation cannot be fulfilled on resourcequota'))
  );
}

/** Builds the error for a `Status` object. */
export function errorFromStatus(status: JsonObject): KubernetesApiError {
  return new KubernetesApiError(
    getString(status, 'message'),
    getNumber(status, 'code') ?? 0,
    getString(status, 'reason'),
    getObject(status, 'details') ?? {},
  );
}

/** Request that failed, for messages about answers without a `Status`. */
export interface FailedRequest {
  method: string;
  group: string;
  /** Plural name of the resource, empty for other paths. */
  resource: string;
  name: string;
}

/** Longest part of an answer that is not JSON to show in an error. */
const MAX_TEXT = 2048;

/** Builds the error for an answer with a failure status. */
export function errorFromResponse(
  request: FailedRequest,
  statusCode: number,
  contentType: string,
  body: string,
  retryAfterSeconds: number,
): KubernetesApiError {
  const status = parseStatus(body);
  if (status) return errorFromStatus(status);
  const isText = contentType === '' || contentType.startsWith('text/');
  const serverMessage = isText ? Buffer.from(body).subarray(0, MAX_TEXT).toString('utf8').trim() : 'unknown';
  const { reason, message } = genericError(statusCode, request.method, serverMessage);
  const { group, resource, name } = request;
  const target = [request.method.toLowerCase(), group === '' ? resource : `${resource}.${group}`, name];
  const suffix = resource === '' ? '' : ` (${target.filter(Boolean).join(' ')})`;
  return new KubernetesApiError(message + suffix, statusCode, reason, {
    ...(group === '' ? {} : { group }),
    ...(resource === '' ? {} : { kind: resource }),
    ...(name === '' ? {} : { name }),
    causes: [{ reason: 'UnexpectedServerResponse', message: serverMessage }],
    ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {}),
  });
}

function parseStatus(body: string): JsonObject | undefined {
  try {
    const value = parseJson(body);
    const isStatus = isObject(value) && getString(value, 'kind') === 'Status';
    return isStatus && getString(value, 'status') !== 'Success' ? value : undefined;
  } catch {
    return undefined;
  }
}

const GENERIC: Readonly<Record<number, readonly [reason: string, message: string]>> = {
  400: ['BadRequest', 'the server rejected our request for an unknown reason'],
  401: ['Unauthorized', 'the server has asked for the client to provide credentials'],
  404: ['NotFound', 'the server could not find the requested resource'],
  405: ['MethodNotAllowed', 'the server does not allow this method on the requested resource'],
  409: ['Conflict', 'the server reported a conflict'],
  422: ['Invalid', 'the server rejected our request due to an error in our request'],
  429: ['TooManyRequests', 'the server has received too many requests and has asked us to try again later'],
  503: ['ServiceUnavailable', 'the server is currently unable to handle the request'],
  504: [
    'Timeout',
    'the server was unable to return a response in the time allotted, but may still be processing the request',
  ],
};

function genericError(
  statusCode: number,
  method: string,
  serverMessage: string,
): { reason: string; message: string } {
  if (statusCode === 409 && method === 'POST')
    return { reason: 'AlreadyExists', message: 'the server reported a conflict' };
  if (statusCode === 403) return { reason: 'Forbidden', message: serverMessage };
  if (statusCode === 415) return { reason: 'UnsupportedMediaType', message: serverMessage };
  if (statusCode === 406) {
    const unknown = serverMessage === '' || serverMessage === 'unknown';
    return {
      reason: 'NotAcceptable',
      message: unknown
        ? 'the server was unable to respond with a content type that the client supports'
        : serverMessage,
    };
  }
  const [reason, message] = GENERIC[statusCode] ?? [];
  if (reason !== undefined && message !== undefined) return { reason, message };
  if (statusCode >= 500) {
    const quoted = JSON.stringify(serverMessage);
    return {
      reason: 'InternalError',
      message: `an error on the server (${quoted}) has prevented the request from succeeding`,
    };
  }
  return {
    reason: '',
    message: `the server responded with the status code ${statusCode} but did not return more information`,
  };
}
