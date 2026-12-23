/** What a server does for a call in the same way for gRPC and gRPC-Web. */
import type { IncomingHttpHeaders } from 'node:http';
import type { JsonObject } from '../json/index.ts';
import { type CallScope, canceled, type Peer, ServerCall } from './call.ts';
import type { Dispatcher, Method } from './dispatch.ts';
import { decodeMessage, encodeMessage, GZIP, packMessage, readMessages } from './frames.ts';
import { isReserved, isSendable, Metadata } from './metadata.ts';
import { type CallStatus, encodeStatus, escapeMessage, RpcError, Status, statusOf } from './status.ts';

/** Limits of a gRPC server. */
export interface MessageLimits {
  /** Longest message in both directions; 200 MiB by default, as in the original. */
  maxMessageSize?: number;
}

/** A call as it comes from a connection. */
export interface IncomingCall {
  /** Full gRPC path. */
  readonly path: string;
  /** The header `grpc-encoding`. */
  readonly encoding: string;
  readonly metadata: Metadata;
  readonly peer: Peer;
  readonly scope: CallScope;
  readonly maxSize: number;
  readonly body: AsyncIterable<Uint8Array>;
  /** Sends bytes to the client. The metadata of `call` belongs in front of the first ones. */
  send(bytes: Buffer, call: ServerCall): Promise<void>;
}

/** The compression of the answer to a client that uses this one. */
export const answerEncoding = (encoding: string): string => (encoding === GZIP ? GZIP : '');

/** Answers a call. Never throws. The result has no `call` when there is no such method. */
export async function answerCall(
  dispatcher: Dispatcher,
  { path, encoding, metadata, peer, scope, maxSize, body, send }: IncomingCall,
): Promise<{ status: CallStatus; call?: ServerCall }> {
  try {
    const method = dispatcher.method(path);
    if (encoding !== '' && encoding !== 'identity' && encoding !== GZIP) throw unknownEncoding(encoding);
    const { signal, deadline } = scope;
    const call = new ServerCall({ method, metadata, peer, deadline, signal });
    const answer = { maxSize, encoding: answerEncoding(encoding) };
    const status = await dispatcher.answer(method, call, {
      requests: decodeAll(method, readMessages(received(body), { maxSize, encoding })),
      async send(response) {
        const message = encodeMessage(() => method.encode(response));
        await send(await packMessage(message, answer), call);
      },
    });
    return { status, call };
  } catch (error) {
    return { status: statusOf(error) };
  } finally {
    scope.end();
  }
}

const unknownEncoding = (encoding: string): RpcError =>
  new RpcError(
    Status.Unimplemented,
    `grpc: Decompressor is not installed for grpc-encoding ${JSON.stringify(encoding)}`,
  );

/** The body of a request. When the client goes away in the middle, the call is cancelled. */
export async function* received(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    yield* body;
  } catch {
    throw canceled();
  }
}

async function* decodeAll(method: Method, messages: AsyncIterable<Buffer>): AsyncGenerator<JsonObject> {
  for await (const message of messages) yield decodeMessage(() => method.decode(message));
}

/** Longest value of a header that nghttp2 reads, which Node uses. It closes the connection when there is a longer one. */
const MAX_HEADER_VALUE = 64_000;

/** The headers that carry a status. */
export function statusHeaders(status: CallStatus): Record<string, string> {
  const headers = {
    'grpc-status': String(status.code),
    // The cut must not leave half of an escape.
    'grpc-message': escapeMessage(status.message).slice(0, MAX_HEADER_VALUE).replace(/%.?$/, ''),
  };
  const details = status.details.length > 0 ? encodeStatus(status) : '';
  const hasDetails = details !== '' && details.length <= MAX_HEADER_VALUE;
  return hasDetails ? { ...headers, 'grpc-status-details-bin': details } : headers;
}

/** Metadata as headers, without what cannot be sent. */
export function toHeaders(metadata: Metadata | undefined): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  for (const [name, values] of metadata ?? []) {
    const valid = values.filter((value) => isSendable(name, value));
    if (valid.length > 0) headers[name] = valid;
  }
  return headers;
}

const VISIBLE = new Set([':authority', 'user-agent', 'content-type']);

/** The headers of a request that services may see, from the list of names and values that Node gives. */
export function metadataOf(rawHeaders: readonly string[]): Metadata {
  const metadata = new Metadata();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase();
    if (!isReserved(name) || VISIBLE.has(name)) metadata.append(name, rawHeaders[i + 1] ?? '');
  }
  const host = metadata.getAll('host');
  metadata.delete('host');
  if (!metadata.has(':authority')) metadata.set(':authority', ...host);
  return metadata;
}

/** Milliseconds of the units in the header `grpc-timeout`. */
const TIME_UNITS: Readonly<Record<string, number>> = {
  H: 3_600_000,
  M: 60_000,
  S: 1000,
  m: 1,
  u: 1e-3,
  n: 1e-6,
};

/** What is wrong with the header `grpc-timeout`, in the words of grpc-go. */
export function timeoutProblem(headers: IncomingHttpHeaders): string | undefined {
  const text = headers['grpc-timeout'];
  if (typeof text !== 'string') return undefined;
  const quoted = JSON.stringify(text);
  if (text.length < 2) return `transport: timeout string is too short: ${quoted}`;
  if (text.length > 9) return `transport: timeout string is too long: ${quoted}`;
  if (!/[HMSmun]$/.test(text)) return `transport: timeout unit is not recognized: ${quoted}`;
  if (/^\d+.$/.test(text)) return undefined;
  return `strconv.ParseUint: parsing ${JSON.stringify(text.slice(0, -1))}: invalid syntax`;
}

/** The time limit in milliseconds that the client has set. */
export function timeoutOf(headers: IncomingHttpHeaders): number | undefined {
  const text = headers['grpc-timeout'];
  if (typeof text !== 'string') return undefined;
  return Number(text.slice(0, -1)) * (TIME_UNITS[text.slice(-1)] ?? 0);
}
