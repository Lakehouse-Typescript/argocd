/** Makes gRPC calls on an HTTP/2 connection. */

import { STATUS_CODES } from 'node:http';
import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  connect,
  constants,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http2';
import { TLSSocket } from 'node:tls';
import { errorMessage } from '../errors.ts';
import { orAborted, untilAborted } from './call.ts';
import {
  type Channel,
  type ChannelCall,
  type ConnectOptions,
  checkStatus,
  codeOfHttpStatus,
  connectTo,
} from './channel.ts';
import { frame, readMessages, writeTo } from './frames.ts';
import { Metadata } from './metadata.ts';
import { RpcError, Status } from './status.ts';

/** Options of {@link GrpcChannel}. */
export interface GrpcChannelOptions extends ConnectOptions {
  /** The header `:authority`. */
  authority: string;
  maxMessageSize: number;
  /** Interval of pings while there are calls; 0 for none. */
  keepAliveMs: number;
}

/** Longest time to wait for a connection, as in grpc-go. */
const CONNECT_TIMEOUT = 20_000;
/** Time after which a ping without an answer means that the connection is lost. */
const PING_TIMEOUT = 20_000;
const MAX_HEADER_SIZE = 16 * 1024 * 1024;
const CONNECTION_WINDOW = 4 * 1024 * 1024;

/** The HTTP/2 connection to a server. It is opened with the first call, and again when it was lost. */
export class GrpcChannel implements Channel {
  readonly #options: GrpcChannelOptions;
  readonly #closed = new AbortController();
  /** The connection for new calls. */
  #session: Promise<ClientHttp2Session> | undefined;
  /** All connections, also those that the server is closing. */
  readonly #sessions = new Set<ClientHttp2Session>();

  constructor(options: GrpcChannelOptions) {
    this.#options = options;
  }

  async *call(call: ChannelCall): AsyncGenerator<Buffer> {
    const { signal, path, headers } = call;
    const session = await orAborted(signal, this.#connection());
    const stream = open(session, {
      ':method': 'POST',
      ':path': path,
      ':authority': this.#options.authority,
      'content-type': 'application/grpc',
      te: 'trailers',
      'grpc-accept-encoding': 'gzip',
      ...copyOf(headers),
    });
    yield* new ClientStream(stream, session, call, this.#options.maxMessageSize).responses();
  }

  #connection(): Promise<ClientHttp2Session> {
    if (this.#closed.signal.aborted) return Promise.reject(closedError());
    if (this.#session !== undefined) return this.#session;
    const opening = this.#open();
    const forget = (): void => {
      if (this.#session === opening) this.#session = undefined;
    };
    opening.then((session) => {
      this.#sessions.add(session);
      session.once('goaway', forget);
      session.once('close', () => {
        this.#sessions.delete(session);
        forget();
      });
    }, forget);
    this.#session = opening;
    return opening;
  }

  async #open(): Promise<ClientHttp2Session> {
    const signal = AbortSignal.any([this.#closed.signal, AbortSignal.timeout(CONNECT_TIMEOUT)]);
    const socket = await connectTo(this.#options, 'h2', signal);
    // Node keeps the socket when TLS fails after the handshake, e.g. because the server refuses our certificate.
    socket.on('error', () => socket.destroy());
    const isEncrypted = socket instanceof TLSSocket;
    if (isEncrypted && socket.alpnProtocol !== 'h2') {
      socket.destroy();
      const reason = 'credentials: cannot check peer: missing selected ALPN property';
      const problem = `transport: authentication handshake failed: ${reason}`;
      throw new RpcError(Status.Unavailable, `connection error: desc = "${problem}"`);
    }
    const session = connect(`${isEncrypted ? 'https' : 'http'}://${this.#options.authority}`, {
      createConnection: () => socket,
      maxSessionMemory: 4096,
      maxSendHeaderBlockLength: MAX_HEADER_SIZE,
      settings: { enablePush: false, maxHeaderListSize: MAX_HEADER_SIZE, initialWindowSize: 1024 * 1024 },
    });
    // The calls report the failure.
    session.on('error', () => {});
    session.on('connect', () => session.setLocalWindowSize(CONNECTION_WINDOW));
    if (this.#options.keepAliveMs > 0) keepAlive(session, this.#options.keepAliveMs);
    return session;
  }

  async close(): Promise<void> {
    this.#closed.abort(closedError());
    // A connection that is being opened gives up now.
    await this.#session?.catch(() => {});
    const closed = [...this.#sessions].map(
      (session) => new Promise<void>((resolve) => session.once('close', resolve)),
    );
    for (const session of this.#sessions) session.destroy(undefined, constants.NGHTTP2_CANCEL);
    await Promise.all(closed);
  }
}

/** Starts a request. A connection that has just been closed cannot take it. */
function open(session: ClientHttp2Session, headers: OutgoingHttpHeaders): ClientHttp2Stream {
  try {
    return session.request(headers);
  } catch (error) {
    throw new RpcError(Status.Unavailable, `transport is closing: ${errorMessage(error)}`, { cause: error });
  }
}

const closedError = (): RpcError => new RpcError(Status.Canceled, 'grpc: the client connection is closing');

const copyOf = (headers: ChannelCall['headers']): Record<string, string[]> =>
  Object.fromEntries(Object.entries(headers).map(([name, values]) => [name, [...values]]));

/** Closes connections whose server does not answer any more. */
function keepAlive(session: ClientHttp2Session, intervalMs: number): void {
  let timeout: NodeJS.Timeout | undefined;
  const timer = setInterval(() => {
    if (activeCalls(session) === 0 || timeout !== undefined) return;
    timeout = setTimeout(() => session.destroy(), PING_TIMEOUT);
    session.ping(() => {
      clearTimeout(timeout);
      timeout = undefined;
    });
  }, intervalMs);
  timer.unref();
  session.once('close', () => {
    clearInterval(timer);
    clearTimeout(timeout);
  });
}

const calls = new WeakMap<ClientHttp2Session, number>();

const activeCalls = (session: ClientHttp2Session): number => calls.get(session) ?? 0;

/** Counts calls. Without any, the connection does not keep the process running. */
function countCall(session: ClientHttp2Session, change: 1 | -1): void {
  const count = activeCalls(session) + change;
  calls.set(session, count);
  if (session.destroyed) return;
  if (count === 0) session.unref();
  else session.ref();
}

/** One call on a connection. */
class ClientStream {
  readonly #stream: ClientHttp2Stream;
  readonly #session: ClientHttp2Session;
  readonly #call: ChannelCall;
  readonly #maxSize: number;
  readonly #closed: Promise<void>;
  /** Set when the requests cannot be sent. */
  #failure: { error: unknown } | undefined;
  #trailers: Metadata | undefined;
  readonly #headers: Promise<IncomingHttpHeaders | undefined>;

  constructor(stream: ClientHttp2Stream, session: ClientHttp2Session, call: ChannelCall, maxSize: number) {
    this.#stream = stream;
    this.#session = session;
    this.#call = call;
    this.#maxSize = maxSize;
    countCall(session, 1);
    // The code of the stream tells what happened.
    stream.on('error', () => {});
    this.#closed = new Promise((resolve) => {
      stream.once('close', () => {
        countCall(session, -1);
        resolve();
      });
    });
    stream.once('trailers', (headers) => {
      this.#trailers = metadataOf(headers);
    });
    this.#headers = new Promise((resolve) => {
      stream.once('response', (headers) => resolve(headers));
      stream.once('close', () => resolve(undefined));
    });
  }

  async *responses(): AsyncGenerator<Buffer> {
    const { signal } = this.#call;
    const stream = this.#stream;
    const onAbort = (): void => stream.close(constants.NGHTTP2_CANCEL);
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const sending = new AbortController();
    const sent = this.#send(sending.signal);
    try {
      yield* this.#receive();
    } finally {
      signal.removeEventListener('abort', onAbort);
      sending.abort();
      // Node keeps a stream that the server has closed while the client was still sending.
      if (stream.closed) stream.destroy();
      else stream.close(constants.NGHTTP2_CANCEL);
      await sent;
    }
  }

  async #send(signal: AbortSignal): Promise<void> {
    const stream = this.#stream;
    try {
      for await (const message of untilAborted(signal, this.#call.messages))
        await writeTo(stream, frame(message));
      stream.end();
    } catch (error) {
      if (signal.aborted || stream.destroyed || stream.closed) return;
      this.#failure = { error };
      stream.close(constants.NGHTTP2_CANCEL);
    }
  }

  async *#receive(): AsyncGenerator<Buffer> {
    const headers = await this.#headers;
    if (headers === undefined) throw this.#error();
    checkResponse(headers);
    const metadata = metadataOf(headers);
    if (metadata.has('grpc-status')) this.#trailers = metadata;
    else this.#call.onHeader(metadata);
    const options = { maxSize: this.#maxSize, encoding: metadata.get('grpc-encoding') ?? '' };
    try {
      yield* readMessages(this.#stream.iterator({ destroyOnReturn: false }), options);
    } catch (error) {
      // Errors of the stream come from Node; the others are about the content.
      if (error instanceof RpcError) throw error;
      throw this.#error();
    }
    if (this.#trailers === undefined && this.#stream.closed) this.#stream.destroy();
    if (this.#trailers === undefined) await this.#closed;
    if (this.#trailers === undefined) throw this.#error();
    this.#call.onTrailer(this.#trailers);
    checkStatus(this.#trailers);
  }

  /** The reason why the stream ended without a status. */
  #error(): unknown {
    const { signal } = this.#call;
    if (signal.aborted) return signal.reason;
    if (this.#failure !== undefined) return this.#failure.error;
    if (this.#session.destroyed) return new RpcError(Status.Unavailable, 'error reading from server: EOF');
    const code = this.#stream.rstCode;
    if (code === constants.NGHTTP2_NO_ERROR)
      return new RpcError(Status.Internal, 'server closed the stream without sending trailers');
    const status = RESET_CODES[code] ?? Status.Unknown;
    const name = RESET_NAMES[code] ?? `unknown error code 0x${code.toString(16)}`;
    return new RpcError(status, `stream terminated by RST_STREAM with error code: ${name}`);
  }
}

const RESET_NAMES = [
  'NO_ERROR',
  'PROTOCOL_ERROR',
  'INTERNAL_ERROR',
  'FLOW_CONTROL_ERROR',
  'SETTINGS_TIMEOUT',
  'STREAM_CLOSED',
  'FRAME_SIZE_ERROR',
  'REFUSED_STREAM',
  'CANCEL',
  'COMPRESSION_ERROR',
  'CONNECT_ERROR',
  'ENHANCE_YOUR_CALM',
  'INADEQUATE_SECURITY',
  'HTTP_1_1_REQUIRED',
];

const RESET_CODES = [
  Status.Internal,
  Status.Internal,
  Status.Internal,
  Status.ResourceExhausted,
  Status.Internal,
  Status.Internal,
  Status.Internal,
  Status.Unavailable,
  Status.Canceled,
  Status.Internal,
  Status.Internal,
  Status.ResourceExhausted,
  Status.PermissionDenied,
  Status.Internal,
];

/** Throws when the answer does not come from a gRPC server. */
function checkResponse(headers: IncomingHttpHeaders): void {
  const type = headers['content-type'];
  if (type !== undefined && /^application\/grpc($|[+;])/.test(type)) return;
  const status = Number(headers[':status']);
  const problem =
    type === undefined
      ? 'malformed header: missing HTTP content-type'
      : `transport: received unexpected content-type ${JSON.stringify(type)}`;
  const text = `unexpected HTTP status code received from server: ${status} (${STATUS_CODES[status] ?? ''})`;
  throw new RpcError(codeOfHttpStatus(status), `${text}; ${problem}`);
}

function metadataOf(headers: IncomingHttpHeaders): Metadata {
  const metadata = new Metadata();
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined && !name.startsWith(':'))
      metadata.append(name, ...(Array.isArray(value) ? value : [String(value)]));
  return metadata;
}
