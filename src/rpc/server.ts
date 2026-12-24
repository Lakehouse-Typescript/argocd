/** One port for gRPC, HTTP/1 and TLS, as in the original. */
import { createServer, type IncomingMessage, type Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  createServer as createTlsServer,
  type SecureContextOptions,
  TLSSocket,
  type TlsOptions,
  type Server as TlsServer,
} from 'node:tls';
import { ArgoError, errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { Dispatcher } from './dispatch.ts';
import { type GrpcOptions, GrpcServer } from './grpc-server.ts';
import { type HttpHandler, offerUpgrade, respondText } from './http.ts';
import { hasValidPath, rawPath } from './url.ts';

/** Options of {@link RpcServer}. */
export interface RpcServerOptions extends GrpcOptions {
  dispatcher: Dispatcher;
  /** Answers HTTP/1 requests. Without it, only gRPC clients can connect. */
  http?: HttpHandler;
  /** Certificate, key and versions of TLS. Clients of gRPC must use it then. */
  tls?: TlsOptions;
  /** Answers HTTP/1 requests that are not encrypted when there is `tls`. Without it, they are refused. */
  redirect?: HttpHandler;
}

/** Where a server listens: a TCP port, 0 for any free one, or the path of a Unix socket. */
export type ListenAddress = { port: number; host?: string } | { path: string };

/** How long a client may take until it has said which protocol it speaks. */
const HANDSHAKE_TIMEOUT = 30_000;

/** How long an unused HTTP/1 connection stays open. Proxies expect more than the 5 seconds of Node. */
const KEEP_ALIVE_TIMEOUT = 120_000;

/** How long a server that closes waits for the rest of a handshake or of a request head. */
const UNFINISHED_GRACE = 1000;

/** Longest request head, as in Go. Tokens in cookies can be long. */
const MAX_REQUEST_HEAD = 1024 * 1024;

/** A server on one port. */
export class RpcServer {
  readonly #grpc: GrpcServer;
  readonly #http: Server;
  readonly #handler: HttpHandler | undefined;
  readonly #redirect: HttpHandler | undefined;
  readonly #tls: TlsServer | undefined;
  readonly #logger: Logger;
  readonly #sockets = new Set<Socket>();
  /** Connections that have not yet said which protocol they speak. */
  readonly #silent = new Set<Socket>();
  /** TLS handshakes that are not finished, by the address of the client. */
  readonly #handshakes = new Map<string, Socket>();
  /** HTTP/1 connections and how many of their requests are being answered. */
  readonly #running = new Map<Socket, number>();
  /** Node's own handling of HTTP/1 connections. */
  readonly #serveHttp: (socket: Socket) => void;
  #isClosing = false;

  constructor({ dispatcher, http, tls, redirect, ...grpc }: RpcServerOptions) {
    this.#logger = grpc.logger ?? silentLogger;
    this.#grpc = new GrpcServer(dispatcher, grpc);
    this.#handler = http;
    this.#redirect = redirect;
    if (tls !== undefined) this.#tls = this.#createTls(tls);
    const options = {
      maxHeaderSize: MAX_REQUEST_HEAD,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT,
      noDelay: true,
      // Finds clients that have vanished.
      keepAlive: true,
      keepAliveInitialDelay: 15_000,
      // Others, like `Upgrade: h2c`, are ordinary requests that offer something we do not need.
      shouldUpgradeCallback: ({ headers }: IncomingMessage) => headers.upgrade?.toLowerCase() === 'websocket',
    };
    this.#http = createServer(options);
    // The HTTP server also accepts the connections, so that its time limits and its `close` work. Its own handler
    // gets only those that turn out to be HTTP/1.
    const listeners = this.#http.listeners('connection');
    this.#serveHttp = (socket) => {
      this.#running.set(socket, 0);
      socket.on('close', () => this.#running.delete(socket));
      for (const listener of listeners) Reflect.apply(listener, this.#http, [socket]);
    };
    this.#http.removeAllListeners('connection');
    this.#http.on('connection', (socket) => this.#accept(socket));
    this.#http.on('request', (request, response) => this.#answer(request, response));
    this.#http.on('upgrade', (request, socket, head) => this.#answerUpgrade(request, socket, head));
  }

  /** Starts to listen and resolves with the address. */
  listen(address: ListenAddress): Promise<AddressInfo | string> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void =>
        reject(new ArgoError('UNAVAILABLE', `cannot listen: ${error.message}`, { cause: error }));
      this.#http.once('error', onError);
      this.#http.listen(address, () => {
        this.#http.off('error', onError);
        this.#http.on('error', (error) => this.#logger.error(`cannot accept connections: ${error.message}`));
        resolve(this.#http.address() ?? '');
      });
    });
  }

  /** Uses another certificate for new connections. */
  setCertificate(options: SecureContextOptions): void {
    this.#tls?.setSecureContext(options);
  }

  /** Takes no new calls and waits for the running ones, but not longer than `graceMs`. */
  async close(graceMs = 20_000): Promise<void> {
    this.#isClosing = true;
    const grace = new AbortController();
    const timer = setTimeout(() => grace.abort(), graceMs);
    grace.signal.addEventListener('abort', () => {
      for (const socket of this.#sockets) socket.destroy();
    });
    const closed = new Promise<void>((resolve) => this.#http.close(() => resolve()));
    this.#tls?.close();
    for (const socket of this.#silent) socket.destroy();
    const unfinished = setTimeout(() => this.#destroyUnfinished(), UNFINISHED_GRACE);
    await Promise.all([closed, this.#grpc.close(grace.signal)]);
    clearTimeout(timer);
    clearTimeout(unfinished);
  }

  /** Ends the connections whose clients have started a handshake or a request, but have not sent all of it. */
  #destroyUnfinished(): void {
    // Handshakes that ended after the start of `close`.
    for (const socket of this.#silent) socket.destroy();
    for (const socket of this.#handshakes.values()) socket.destroy();
    for (const [socket, count] of this.#running) if (count === 0) socket.destroy();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #createTls(options: TlsOptions): TlsServer {
    // The first common protocol of this list is used. Browsers get HTTP/1, because HTTP/2 is only for gRPC.
    const ALPNProtocols = this.#handler === undefined ? ['h2'] : ['http/1.1', 'h2'];
    const protocols = { ALPNProtocols, handshakeTimeout: HANDSHAKE_TIMEOUT };
    const server = createTlsServer({ ...protocols, ...options }, (socket) => {
      this.#handshakes.delete(clientOf(socket));
      socket.on('error', () => socket.destroy());
      this.#sniff(socket, (protocol) => {
        if (protocol === 'http2') this.#serveGrpc(socket);
        else if (protocol === 'http1' && this.#handler !== undefined) this.#serveHttp(socket);
        else socket.destroy();
      });
    });
    server.on('tlsClientError', (error, socket) => {
      this.#logger.debug(`TLS handshake failed: ${error.message}`);
      socket.destroy();
    });
    return server;
  }

  #accept(socket: Socket): void {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    // Without a listener, a client that resets the connection would end the process.
    socket.on('error', () => socket.destroy());
    const tls = this.#tls;
    const http = tls === undefined ? this.#handler : this.#redirect;
    this.#sniff(socket, (protocol) => {
      if (protocol === 'tls' && tls !== undefined) {
        // Closes connections that the client ends during the handshake.
        socket.allowHalfOpen = false;
        const client = clientOf(socket);
        this.#handshakes.set(client, socket);
        socket.on('close', () => {
          if (this.#handshakes.get(client) === socket) this.#handshakes.delete(client);
        });
        tls.emit('connection', socket);
      } else if (protocol === 'http2' && tls === undefined) this.#serveGrpc(socket);
      else if (protocol === 'http1' && http !== undefined) this.#serveHttp(socket);
      else socket.destroy();
    });
  }

  /** `close` only waits for the gRPC connections that it has found, so there must not be any new ones after it. */
  #serveGrpc(socket: Socket): void {
    if (this.#isClosing) socket.destroy();
    else this.#grpc.accept(socket);
  }

  /** Finds out which protocol a client speaks. */
  #sniff(socket: Socket, serve: (protocol: Protocol) => void): void {
    const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT);
    this.#silent.add(socket);
    const stop = (): void => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('end', onEnd);
    };
    const onEnd = (): void => {
      stop();
      socket.destroy();
    };
    const onReadable = (): void => {
      const start: Buffer | null = socket.read(PREFACE.length);
      if (start === null) return;
      stop();
      socket.unshift(start);
      // The socket leaves the reading mode of 'readable' only after the current event.
      setImmediate(() => {
        this.#silent.delete(socket);
        if (!socket.destroyed) serve(protocolOf(start));
      });
    };
    socket.on('readable', onReadable);
    socket.on('end', onEnd);
    socket.once('close', () => {
      stop();
      this.#silent.delete(socket);
    });
  }

  #answer(request: IncomingMessage, response: ServerResponse): void {
    const { socket } = request;
    request.on('error', () => {});
    response.on('error', () => {});
    this.#count(socket, 1);
    response.once('close', () => {
      this.#count(socket, -1);
      if (this.#isClosing) socket.destroySoon();
    });
    this.#handle(request, response).catch((error: unknown) => {
      this.#logger.error(`cannot answer ${request.method} ${rawPath(request)}: ${errorMessage(error)}`, {
        stack: error instanceof Error ? error.stack : undefined,
      });
      if (response.headersSent) response.destroy();
      else respondText(response, 500, 'Internal Server Error');
    });
  }

  #count(socket: Socket, change: number): void {
    const count = this.#running.get(socket);
    if (count !== undefined) this.#running.set(socket, count + change);
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!hasValidPath(request)) {
      respondText(response, 400, '400 Bad Request');
      return;
    }
    const needsTls = this.#tls !== undefined && !(request.socket instanceof TLSSocket);
    await (needsTls ? this.#redirect : this.#handler)?.(request, response);
  }

  #answerUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const response = new ServerResponse(request);
    response.shouldKeepAlive = false;
    response.assignSocket(request.socket);
    response.once('finish', () => request.socket.destroySoon());
    offerUpgrade(response, { socket, head });
    this.#answer(request, response);
  }
}

const clientOf = ({ remoteAddress, remotePort }: Socket): string => `${remoteAddress} ${remotePort}`;

type Protocol = 'tls' | 'http1' | 'http2';

/** The first bytes of an HTTP/2 connection. No HTTP/1 method starts like that. */
const PREFACE = Buffer.from('PRI');

function protocolOf(start: Buffer): Protocol {
  if (start[0] === 0x16) return 'tls';
  return start.equals(PREFACE) ? 'http2' : 'http1';
}
