/** A reverse proxy in front of one service of an extension. */
import {
  Agent,
  type ClientRequest,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TLSSocket } from 'node:tls';
import { tlsOptions } from '../../auth/http-client.ts';
import { type Endpoint, endpointOf, openConnection, startTls } from '../../cluster/proxy.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import type { Logger } from '../../log.ts';
import { type Hijacked, hijack, isUpgrade } from '../../rpc/index.ts';
import type { ConnectionLimits, ServiceConfig } from './config.ts';
import { endToEndHeaders, type HeaderFields, headerValue, toHeaders } from './headers.ts';

const TLS_TIMEOUT_MS = 10_000;
/** Node reads only 16 KiB by default, Go 10 MiB. */
const MAX_RESPONSE_HEAD = 1 << 20;

/** These requests can be sent again when nobody knows whether they have arrived. */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

/** Must not reach the service, or only with values of our own. */
const REPLACED = [
  'authorization',
  'cookie',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'host',
  'content-length',
  // Our server has already told the client to go on.
  'expect',
];

/** What a service answers: a response, or a connection that speaks another protocol from now on. */
interface Reply {
  readonly message: IncomingMessage;
  readonly tunnel?: Hijacked;
}

/** Connects to a service and keeps connections for the next requests. */
class ServiceAgent extends Agent {
  readonly #connect: () => Promise<Socket>;

  constructor(
    { keepAliveMs, idleConnectionTimeoutMs, maxIdleConnections }: ConnectionLimits,
    connect: () => Promise<Socket>,
  ) {
    super({
      keepAlive: true,
      keepAliveMsecs: keepAliveMs,
      // Node takes 0 for its own default.
      maxFreeSockets: Math.max(maxIdleConnections, 1),
      timeout: idleConnectionTimeoutMs,
    });
    this.#connect = connect;
  }

  override createConnection(
    _options: object,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): undefined {
    void this.#connect().then(
      (socket) => callback?.(null, socket),
      (error: Error) => callback?.(error, undefined as never),
    );
    return undefined;
  }
}

/** Passes requests on to one service. Close it when nobody needs it any more. */
export class Backend {
  readonly #service: ServiceConfig;
  readonly #logger: Logger;
  readonly #agent: ServiceAgent;
  /** Connections that speak another protocol, which the agent does not know any more. */
  readonly #tunnels = new Set<Duplex>();

  constructor(service: ServiceConfig, limits: ConnectionLimits, logger: Logger) {
    this.#service = service;
    this.#logger = logger;
    this.#agent = new ServiceAgent(limits, () => connect(service, limits));
  }

  /**
   * Sends a request to the service under another path and answers with its response, or with status 502 when there is
   * none. `identity` has headers that only we may set, empty ones without a value. Resolves with the status when everything has
   * been sent.
   */
  async forward(
    request: IncomingMessage,
    response: ServerResponse,
    { path, identity }: { readonly path: string; readonly identity: ReadonlyMap<string, string> },
  ): Promise<number> {
    try {
      const headers = this.#headersFor(request, response, identity);
      return await this.#exchange(request, response, path, headers);
    } catch (error) {
      if (!response.closed) this.#logger.warn(`http: proxy error: ${errorMessage(error)}`);
      if (!response.headersSent) response.writeHead(502, { 'Content-Length': 0 }).end();
      // The client must not take what it has got for the whole response.
      else response.destroy();
      return response.statusCode;
    }
  }

  /** Closes the connections as soon as they are not used any more. */
  retire(): void {
    this.#agent.maxFreeSockets = 0;
    for (const sockets of Object.values(this.#agent.freeSockets))
      for (const socket of sockets ?? []) socket.destroy();
  }

  /** Closes all connections at once. */
  close(): void {
    this.retire();
    this.#agent.destroy();
    for (const socket of this.#tunnels) socket.destroy();
  }

  #headersFor(
    request: IncomingMessage,
    response: ServerResponse,
    identity: ReadonlyMap<string, string>,
  ): HeaderFields {
    const { method = 'GET', socket, headers: received } = request;
    const headers = endToEndHeaders(request);
    for (const name of [...REPLACED, ...identity.keys()]) headers.delete(name);
    const set = (name: string, value: string): unknown => headers.set(name, [value]);
    // After those of the client, whose header `Connection` could otherwise make us drop them.
    for (const [name, value] of identity) if (value !== '') set(name, headerValue(value));
    set('x-forwarded-for', (socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/, ''));
    set('x-forwarded-host', received.host ?? '');
    set('x-forwarded-proto', socket instanceof TLSSocket ? 'https' : 'http');
    for (const { name, value } of this.#service.headers) set(name.toLowerCase(), headerValue(value));

    set('host', this.#service.host);
    headers.delete('content-length');
    if (isUpgrade(response)) {
      set('connection', 'Upgrade');
      set('upgrade', received.upgrade ?? '');
    } else if (received['transfer-encoding'] !== undefined) set('transfer-encoding', 'chunked');
    else if (hasBody(request) || ['POST', 'PUT', 'PATCH'].includes(method))
      set('content-length', received['content-length'] ?? '0');
    return headers;
  }

  async #exchange(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    headers: HeaderFields,
  ): Promise<number> {
    const { method = 'GET' } = request;
    const outgoing = httpRequest({
      agent: this.#agent,
      method,
      path,
      headers: toHeaders(headers),
      setHost: false,
      maxHeaderSize: MAX_RESPONSE_HEAD,
    });
    const onGone = (): void => {
      outgoing.destroy();
    };
    response.once('close', onGone);
    try {
      const replying = replyTo(outgoing);
      if (hasBody(request)) request.pipe(outgoing);
      else outgoing.end();
      let reply: Reply;
      try {
        reply = await replying;
      } catch (error) {
        // The service may have closed the connection just when we chose it. Each attempt uses up such a connection.
        const isStale = outgoing.reusedSocket && !response.closed;
        if (!isStale || hasBody(request) || !REPEATABLE.has(method)) throw error;
        return await this.#exchange(request, response, path, headers);
      }
      return await this.#answer(request, response, reply);
    } finally {
      response.off('close', onGone);
      // The rest of a request that has already been answered.
      if (!outgoing.writableFinished) outgoing.destroy();
    }
  }

  async #answer(request: IncomingMessage, response: ServerResponse, reply: Reply): Promise<number> {
    const { message, tunnel } = reply;
    if (tunnel !== undefined) {
      const { upgrade = '' } = message.headers;
      const wanted = isUpgrade(response) ? (request.headers.upgrade ?? '') : '';
      if (upgrade === '' || upgrade.toLowerCase() !== wanted.toLowerCase()) {
        tunnel.socket.destroy();
        throw new ArgoError('UNAVAILABLE', 'the service switched to a protocol that nobody asked for');
      }
      await this.#connectWith(tunnel, message, hijack(response));
      // The metrics of the original do not see the real one, 101.
      return 200;
    }
    const status = message.statusCode ?? 502;
    for (const [name, values] of Object.entries(toHeaders(endToEndHeaders(message))))
      response.setHeader(name, values);
    response.writeHead(status);
    const { 'content-length': length, 'content-type': type = '' } = message.headers;
    // Streams may take their time until there is something to say. This sends the headers, as `flushHeaders` would do,
    // which however takes the bytes of their values for characters.
    if (length === undefined || type.startsWith('text/event-stream')) response.write(Buffer.alloc(0));
    await pipeline(message, response);
    return status;
  }

  /** Lets client and service talk until one of them has gone. */
  async #connectWith(service: Hijacked, { rawHeaders }: IncomingMessage, client: Hijacked): Promise<void> {
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (let index = 0; index < rawHeaders.length; index += 2)
      lines.push(`${rawHeaders[index]}: ${rawHeaders[index + 1]}`);
    const sockets = [service.socket, client.socket];
    for (const socket of sockets) {
      this.#tunnels.add(socket);
      // Those that come when the pipelines do not listen any more.
      socket.on('error', () => undefined);
    }
    client.socket.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    client.socket.write(service.head);
    service.socket.write(client.head);
    await Promise.allSettled([
      pipeline(client.socket, service.socket),
      pipeline(service.socket, client.socket),
    ]);
    for (const socket of sockets) {
      socket.destroy();
      this.#tunnels.delete(socket);
    }
  }
}

const hasBody = ({ headers }: IncomingMessage): boolean =>
  headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0;

function replyTo(outgoing: ClientRequest): Promise<Reply> {
  return new Promise((resolve, reject) => {
    outgoing.once('response', (message) => resolve({ message }));
    outgoing.once('upgrade', (message, socket, head) => resolve({ message, tunnel: { socket, head } }));
    // Stays there for the errors that come later.
    outgoing.on('error', reject);
    outgoing.once('close', () => reject(new ArgoError('UNAVAILABLE', 'the connection was closed')));
  });
}

/** Opens a connection to a service. Proxies from the environment are not used for them. */
async function connect({ scheme, host }: ServiceConfig, limits: ConnectionLimits): Promise<Socket> {
  if (scheme !== 'http' && scheme !== 'https')
    throw new ArgoError('INVALID_ARGUMENT', `unsupported protocol scheme "${scheme}"`);
  const url = `${scheme}://${host}`;
  if (!URL.canParse(url)) throw new ArgoError('INVALID_ARGUMENT', 'the service has no valid host');
  const endpoint: Endpoint = endpointOf(new URL(url));
  const socket = await openConnection(endpoint, undefined, AbortSignal.timeout(limits.connectionTimeoutMs));
  socket.setKeepAlive(true, limits.keepAliveMs);
  if (scheme === 'http') return socket;
  const servername = isIP(endpoint.host) === 0 ? endpoint.host : '';
  const options = { ...tlsOptions({}), host: endpoint.host, servername };
  return startTls(socket, options, AbortSignal.timeout(TLS_TIMEOUT_MS));
}
