/** Serves the REST API: turns HTTP requests into calls of gRPC methods, as grpc-gateway does in the original. */
import type { IncomingMessage } from 'node:http';
import type { JsonObject } from '../json/index.ts';
import { CallScope, canceled, ServerCall } from './call.ts';
import { decode, encode } from './codec.ts';
import type { Dispatcher } from './dispatch.ts';
import { decodeMessage, encodeMessage, MAX_MESSAGE_SIZE } from './frames.ts';
import { type HttpHandler, respondText } from './http.ts';
import { type MessageLimits, received, timeoutOf, timeoutProblem } from './incoming.ts';
import { fieldFromJson, fromJson, messagesFromJson } from './json-reader.ts';
import { isReserved, Metadata } from './metadata.ts';
import { setField } from './query.ts';
import { type ResponseHook, refuse, restWriter } from './rest-response.ts';
import { type FoundRoute, RouteTable } from './routes.ts';
import { serviceTypes } from './schema.ts';
import { RpcError, Status, statusOf } from './status.ts';
import { parseQuery, rawPath, rawQuery, unescapePath } from './url.ts';
import { decodeUtf8 } from './wire.ts';

/** Options of {@link gateway}. */
export interface GatewayOptions extends MessageLimits {
  /** Compress responses when the client accepts it. */
  gzip?: boolean;
  /**
   * True for paths whose segments reach the service still escaped, so that they may contain `%2F`. Gets the path as
   * the client has sent it.
   */
  keepsEscapes?: (path: string) => boolean;
  /** Sets headers, such as cookies, before the response is sent. */
  onResponse?: ResponseHook;
}

/** Answers the REST routes of all services of the dispatcher. */
export function gateway(dispatcher: Dispatcher, options: GatewayOptions = {}): HttpHandler {
  const { gzip = false, keepsEscapes, onResponse, maxMessageSize = MAX_MESSAGE_SIZE } = options;
  const routes = new RouteTable(serviceTypes().filter(({ name }) => dispatcher.serviceNames.has(name)));
  return async (request, response) => {
    const path = rawPath(request);
    const found = routes.find(
      request.method ?? '',
      keepsEscapes?.(path) === true ? path : unescapePath(path),
    );
    if (typeof found === 'number') {
      respondText(response, found, found === 404 ? 'Not Found' : 'Method Not Allowed');
      return;
    }
    const { headers, socket } = request;
    const hasTimeout = timeoutProblem(headers) === undefined;
    const scope = new CallScope(hasTimeout ? timeoutOf(headers) : undefined);
    response.once('close', () => scope.abort(canceled()));
    const { deadline, signal } = scope;
    const peer = { address: socket.remoteAddress ?? '', port: socket.remotePort ?? 0 };
    const method = dispatcher.method(found.method.path);
    const call = new ServerCall({ method, metadata: gatewayMetadata(request), peer, deadline, signal });
    const exchange = { request, response, method: found.method, call, gzip, onResponse };
    try {
      if (!hasTimeout) throw invalid(`invalid grpc-timeout: ${headers['grpc-timeout']}`);
      const requests = eachOf(await messagesOf(request, found, maxMessageSize));
      const writer = restWriter(exchange);
      writer.end(
        await dispatcher.answer(method, call, { requests, send: (message) => writer.send(message) }),
      );
    } catch (error) {
      refuse(exchange, statusOf(error));
    } finally {
      scope.end();
    }
  };
}

async function* eachOf<T>(items: readonly T[]): AsyncGenerator<T> {
  yield* items;
}

const invalid = (message: string): RpcError => new RpcError(Status.InvalidArgument, message);

/** The messages of a request, as they would come out of a gRPC connection. */
async function messagesOf(request: IncomingMessage, found: FoundRoute, limit: number): Promise<JsonObject[]> {
  const { request: type, isClientStream } = found.method;
  const text = found.route.body === '' ? '' : await readText(request, limit);
  const messages = orInvalid(() =>
    isClientStream ? [...messagesFromJson(type, text)] : [messageOf(request, found, text)],
  );
  return messages.map((message) => {
    const bytes = encodeMessage(() => encode(type, message));
    return decodeMessage(() => decode(type, bytes));
  });
}

/** Does something with what the client has sent; every error becomes INVALID_ARGUMENT. */
function orInvalid<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw invalid(statusOf(error).message);
  }
}

/** The original does not use this part of the path: an update changes the application that the body names. */
const IGNORED_PARAMETER = 'application.metadata.name';

/** Puts a message together from the body, the path and the query, in this order. */
function messageOf(
  request: IncomingMessage,
  { method, route, parameters }: FoundRoute,
  body: string,
): JsonObject {
  const { request: type } = method;
  const message: JsonObject = route.body === '*' ? fromJson(type, body) : {};
  const field = type.fields.find(({ protoName }) => protoName === route.body);
  if (field !== undefined) {
    const value = fieldFromJson(field, type, body);
    if (value !== undefined) message[field.name] = value;
  }
  for (const [path, value] of parameters) {
    if (path === IGNORED_PARAMETER) continue;
    try {
      setField(type, message, path, [value]);
    } catch (error) {
      throw invalid(`type mismatch, parameter: ${path}, error: ${statusOf(error).message}`);
    }
  }
  const bound = [route.body, ...parameters.keys()];
  if (route.body === '*' || type.fields.every(({ protoName }) => bound.includes(protoName))) return message;
  for (const [name, values] of parseQuery(rawQuery(request)))
    setParameter(type, message, name, values, bound);
  return message;
}

/** Sets a field from the query, unless the body or the path has it. */
function setParameter(
  type: FoundRoute['method']['request'],
  message: JsonObject,
  name: string,
  values: readonly string[],
  bound: readonly string[],
): void {
  // `field[key]=value` is meant for maps, which no request has. The original then puts the key before the values.
  const open = name.endsWith(']') && !name.includes('\n') ? name.lastIndexOf('[') : -1;
  const path = open < 0 ? name : name.slice(0, open);
  if (bound.some((taken) => taken !== '' && (path === taken || path.startsWith(`${taken}.`)))) return;
  setField(type, message, path, open < 0 ? values : [name.slice(open + 1, -1), ...values]);
}

async function readText(request: IncomingMessage, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of received(request)) {
    size += chunk.length;
    if (size > limit)
      throw new RpcError(
        Status.ResourceExhausted,
        `grpc: received message larger than max (${size} vs. ${limit})`,
      );
    chunks.push(chunk);
  }
  return decodeUtf8(Buffer.concat(chunks, size));
}

/** Headers of HTTP that services get with the prefix `grpcgateway-`. */
const FORWARDED = new Set([
  'accept',
  'accept-charset',
  'accept-language',
  'accept-ranges',
  'authorization',
  'cache-control',
  'content-type',
  'cookie',
  'date',
  'expect',
  'from',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-schedule-tag-match',
  'if-unmodified-since',
  'max-forwards',
  'origin',
  'pragma',
  'referer',
  'user-agent',
  'via',
  'warning',
]);

const METADATA_PREFIX = 'grpc-metadata-';

/** The metadata that services get for a REST request. */
function gatewayMetadata(request: IncomingMessage): Metadata {
  const metadata = new Metadata();
  const { rawHeaders, headers } = request;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase();
    const value = rawHeaders[i + 1] ?? '';
    if (name === 'authorization') metadata.append(name, value);
    const inner = name.startsWith(METADATA_PREFIX) ? name.slice(METADATA_PREFIX.length) : '';
    if (FORWARDED.has(name)) metadata.append(`grpcgateway-${name}`, value);
    else if (inner !== '' && !isReserved(inner)) metadata.append(inner, value);
  }
  const host = headers['x-forwarded-host']?.toString() || headers.host;
  if (host !== undefined) metadata.append('x-forwarded-host', host);
  const address = request.socket.remoteAddress;
  const known = headers['x-forwarded-for']?.toString();
  if (address !== undefined) metadata.append('x-forwarded-for', known ? `${known}, ${address}` : address);
  return metadata;
}
