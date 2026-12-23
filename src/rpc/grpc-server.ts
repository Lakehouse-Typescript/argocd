/** Serves gRPC on HTTP/2 connections. */
import {
  constants,
  type IncomingHttpHeaders,
  performServerHandshake,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
import type { Socket } from 'node:net';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { CallScope, canceled, type Peer, type ServerCall } from './call.ts';
import type { Dispatcher } from './dispatch.ts';
import { MAX_MESSAGE_SIZE, writeTo } from './frames.ts';
import {
  answerCall,
  answerEncoding,
  type MessageLimits,
  metadataOf,
  statusHeaders,
  timeoutOf,
  timeoutProblem,
  toHeaders,
} from './incoming.ts';
import { PingPolicy } from './pings.ts';
import { type CallStatus, Status } from './status.ts';

/** Options of {@link GrpcServer}. */
export interface GrpcOptions extends MessageLimits {
  /** Clients that send pings more often than this are disconnected; 10 s by default. */
  minPingIntervalMs?: number;
  logger?: Logger;
}

/** Longest list of headers in both directions. */
const MAX_HEADER_SIZE = 16 * 1024 * 1024;

const SESSION_OPTIONS = {
  // Megabytes. Node counts what is waiting to be sent and refuses calls above the limit, so it must be larger than
  // several of the longest messages.
  maxSessionMemory: 4096,
  maxHeaderListPairs: 1000,
  maxSendHeaderBlockLength: MAX_HEADER_SIZE,
  settings: { maxHeaderListSize: MAX_HEADER_SIZE, initialWindowSize: 1024 * 1024 },
};

/** Bytes that a client may send on one connection before the server has read them. */
const CONNECTION_WINDOW = 4 * 1024 * 1024;

/** The gRPC side of a server: all its HTTP/2 connections. */
export class GrpcServer {
  readonly #dispatcher: Dispatcher;
  readonly #maxSize: number;
  readonly #minPingIntervalMs: number;
  readonly #logger: Logger;
  readonly #sessions = new Set<ServerHttp2Session>();

  constructor(dispatcher: Dispatcher, options: GrpcOptions = {}) {
    this.#dispatcher = dispatcher;
    this.#maxSize = options.maxMessageSize ?? MAX_MESSAGE_SIZE;
    this.#minPingIntervalMs = options.minPingIntervalMs ?? 10_000;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Serves a connection on which the client is about to start HTTP/2. The caller handles errors of the socket. */
  accept(socket: Socket): void {
    const session = performServerHandshake(socket, SESSION_OPTIONS);
    // A client that has closed its half is gone. Node would keep the connection.
    socket.on('end', () => socket.destroy());
    const peer = { address: socket.remoteAddress ?? '', port: socket.remotePort ?? 0 };
    const pings = new PingPolicy(this.#minPingIntervalMs);
    this.#sessions.add(session);
    session.setLocalWindowSize(CONNECTION_WINDOW);
    session.on('error', (error) => this.#logger.debug(`gRPC connection failed: ${errorMessage(error)}`));
    session.on('close', () => this.#sessions.delete(session));
    session.on('ping', () => {
      if (pings.accepts(Date.now())) return;
      session.goaway(constants.NGHTTP2_ENHANCE_YOUR_CALM, 0, Buffer.from('too_many_pings'));
      session.destroy();
    });
    session.on('stream', (stream, headers, _flags, rawHeaders: string[]) => {
      pings.calls++;
      stream.on('error', (error) => this.#logger.debug(`gRPC call failed: ${errorMessage(error)}`));
      stream.on('close', () => pings.calls--);
      this.#serve(stream, headers, metadataOf(rawHeaders), peer, pings).catch((error: unknown) => {
        this.#logger.error(`cannot answer a gRPC call: ${errorMessage(error)}`);
        stream.destroy();
      });
    });
  }

  async #serve(
    stream: ServerHttp2Stream,
    headers: IncomingHttpHeaders,
    metadata: ReturnType<typeof metadataOf>,
    peer: Peer,
    pings: PingPolicy,
  ): Promise<void> {
    const encoding = String(headers['grpc-encoding'] ?? '');
    const reply = new Reply(stream, answerEncoding(encoding), contentType(headers));
    const refusal = refuse(headers);
    if (refusal !== undefined) {
      const { httpStatus, code, message } = refusal;
      reply.end({ code, message, details: [] }, undefined, httpStatus);
      return;
    }
    const scope = new CallScope(timeoutOf(headers));
    stream.on('close', () => scope.abort(canceled()));
    // The stream may already have ended while this function was not yet running.
    if (stream.destroyed) scope.abort(canceled());
    const { status, call } = await answerCall(this.#dispatcher, {
      path: headers[':path'] ?? '',
      encoding,
      metadata,
      peer,
      scope,
      maxSize: this.#maxSize,
      body: stream.iterator({ destroyOnReturn: false }),
      send: (bytes, from) => {
        pings.sent();
        return reply.send(bytes, from);
      },
    });
    pings.sent();
    reply.end(status, call);
  }

  /** Takes no new calls and waits for the running ones; ends them when the signal is aborted. */
  async close(signal: AbortSignal): Promise<void> {
    const sessions = [...this.#sessions];
    const destroy = (): void => {
      for (const session of sessions) session.destroy(undefined, constants.NGHTTP2_CANCEL);
    };
    // `close` ignores its callback when the session has been destroyed but not yet told that it is closed.
    const closed = sessions.map((session) => new Promise<void>((resolve) => session.once('close', resolve)));
    for (const session of sessions) session.close();
    if (signal.aborted) destroy();
    else signal.addEventListener('abort', destroy, { once: true });
    await Promise.all(closed);
    signal.removeEventListener('abort', destroy);
  }
}

/** The answer to one call. */
class Reply {
  readonly #stream: ServerHttp2Stream;
  readonly #encoding: string;
  readonly #contentType: string;

  constructor(stream: ServerHttp2Stream, encoding: string, type: string) {
    this.#stream = stream;
    this.#encoding = encoding;
    this.#contentType = type;
  }

  async send(bytes: Buffer, call: ServerCall): Promise<void> {
    this.#sendHeaders(call);
    await writeTo(this.#stream, bytes);
  }

  #sendHeaders(call: ServerCall): void {
    if (this.#stream.headersSent || this.#stream.destroyed) return;
    const encoding = this.#encoding === '' ? {} : { 'grpc-encoding': this.#encoding };
    const headers = { ':status': 200, 'content-type': this.#contentType, ...encoding };
    this.#stream.respond({ ...headers, ...toHeaders(call.headers) }, { waitForTrailers: true });
  }

  end(status: CallStatus, call: ServerCall | undefined, httpStatus = 200): void {
    const stream = this.#stream;
    if (stream.destroyed) return;
    if (call !== undefined && !call.headers.isEmpty) this.#sendHeaders(call);
    const trailers = { ...statusHeaders(status), ...toHeaders(call?.trailers) };
    if (stream.headersSent) {
      stream.once('wantTrailers', () => {
        stream.sendTrailers(trailers);
        stopReading(stream);
      });
      stream.end();
    } else {
      const headers = { ':status': httpStatus, 'content-type': this.#contentType };
      stream.respond({ ...headers, ...trailers }, { endStream: true });
      stopReading(stream);
    }
  }
}

/** Tells a client that is still sending that nobody listens any more. */
function stopReading(stream: ServerHttp2Stream): void {
  if (stream.readableEnded) return;
  // Later, because this frame would otherwise overtake the trailers.
  setImmediate(() => stream.close(constants.NGHTTP2_NO_ERROR));
}

const BASE_TYPE = 'application/grpc';

/** What stands after the base type and its separator, or `undefined` when it is not gRPC. */
function subtypeOf(headers: IncomingHttpHeaders): string | undefined {
  const type = headers['content-type'] ?? '';
  if (type === BASE_TYPE) return '';
  return /^application\/grpc[+;]/.test(type) ? type.slice(BASE_TYPE.length + 1) : undefined;
}

function contentType(headers: IncomingHttpHeaders): string {
  const subtype = subtypeOf(headers) ?? '';
  return subtype === '' ? BASE_TYPE : `${BASE_TYPE}+${subtype}`;
}

/** Why a request is not a valid gRPC call. */
interface Refusal {
  httpStatus: number;
  code: number;
  message: string;
}

function refuse(headers: IncomingHttpHeaders): Refusal | undefined {
  if (subtypeOf(headers) === undefined) {
    const message = `invalid gRPC request content-type ${JSON.stringify(headers['content-type'] ?? '')}`;
    return { httpStatus: 415, code: Status.InvalidArgument, message };
  }
  const code = Status.Internal;
  const problem = timeoutProblem(headers);
  if (problem !== undefined) return { httpStatus: 400, code, message: `malformed grpc-timeout: ${problem}` };
  if (headers[':authority'] === undefined && headers.host === undefined)
    return { httpStatus: 400, code, message: 'no host or :authority header present' };
  if (headers[':method'] !== 'POST') {
    const method = JSON.stringify(headers[':method']);
    const message = `Received a HEADERS frame with :method ${method} which should be POST`;
    return { httpStatus: 405, code, message };
  }
  if (timeoutOf(headers) === 0)
    return { httpStatus: 200, code: Status.DeadlineExceeded, message: 'context deadline exceeded' };
  return undefined;
}
