/** HTTP requests to one API server: keep-alive connections, TLS, proxies, credentials and compression. */
import { Agent, type AgentOptions, request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP, type Socket } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import { createSecureContext, getCACertificates, rootCertificates, type SecureContext } from 'node:tls';
import { createGunzip } from 'node:zlib';
import { ArgoError, errorMessage } from '../errors.ts';
import type { ClusterConnection } from './config.ts';
import { type CredentialSource, type Credentials, credentialSource } from './credentials.ts';
import { endpointOf, openConnection, proxyAuthorization, proxyFromEnvironment, startTls } from './proxy.ts';

/** Time limits of connections. */
export interface ConnectionTimeouts {
  /** For the TCP connection, including the one to a proxy. */
  connectMs: number;
  tlsHandshakeMs: number;
  /** After which an unused connection is closed. */
  idleMs: number;
}

/** One HTTP request. */
export interface HttpRequest {
  method: string;
  /** Path below the server URL, starting with a slash and already escaped. */
  path: string;
  query?: URLSearchParams;
  headers?: Record<string, string | readonly string[]>;
  body?: string;
  signal: AbortSignal;
}

/** The answer to a request. The body must be read or destroyed. */
export interface HttpResponse {
  statusCode: number;
  headers: IncomingMessage['headers'];
  body: Readable;
}

type ConnectCallback = (error: Error | null, socket: Duplex) => void;

/** Opens connections for {@link Transport} and keeps them for later requests. */
class ApiAgent extends Agent {
  readonly #open: (signal: AbortSignal) => Promise<Socket>;
  readonly #closed = new AbortController();

  constructor(options: AgentOptions, open: (signal: AbortSignal) => Promise<Socket>) {
    super(options);
    this.#open = open;
  }

  override createConnection(_options: unknown, callback?: ConnectCallback): undefined {
    this.#open(this.#closed.signal).then(
      (socket) => callback?.(null, socket),
      // Node ignores the socket when there is an error, but its type requires one.
      (error: Error) => (callback as ((error: Error) => void) | undefined)?.(error),
    );
    return undefined;
  }

  /** Closes all connections, also those that are being opened. */
  override destroy(): void {
    this.#closed.abort(new ArgoError('ABORTED', 'the client was closed'));
    super.destroy();
  }
}

/** Sends requests to one API server. */
export class Transport {
  readonly server: URL;
  readonly #connection: ClusterConnection;
  readonly #timeouts: ConnectionTimeouts;
  readonly #credentials: CredentialSource;
  readonly #proxy: URL | undefined;
  /** Connections belong to the client certificate they were opened with. */
  #agent: { agent: ApiAgent; certificate: Credentials['certificate'] } | undefined;

  constructor(connection: ClusterConnection, timeouts: ConnectionTimeouts) {
    this.#connection = connection;
    this.#timeouts = timeouts;
    this.server = serverUrl(connection);
    this.#credentials = credentialSource(connection);
    const { proxyUrl = '' } = connection.config;
    this.#proxy = proxyUrl === '' ? proxyFromEnvironment(this.server) : new URL(proxyUrl);
    secureContext(connection, undefined);
  }

  /** Closes all connections. */
  close(): void {
    this.#agent?.agent.destroy();
    this.#agent = undefined;
  }

  /** The full URL of a path. */
  url(path: string, query?: URLSearchParams): URL {
    const url = new URL(this.server);
    url.pathname = this.server.pathname.replace(/\/$/, '') + path;
    if (query !== undefined && query.size > 0) url.search = query.toString();
    return url;
  }

  /** The agent and the `Authorization` header for a request that is sent by other means, such as a WebSocket. */
  async prepare(): Promise<{ agent: Agent; credentials: Credentials }> {
    const credentials = await this.#credentials.get();
    if (this.#agent && this.#agent.certificate !== credentials.certificate) this.close();
    this.#agent ??= { agent: this.#createAgent(credentials), certificate: credentials.certificate };
    return { agent: this.#agent.agent, credentials };
  }

  /** Makes the next request fetch new credentials when the server rejected these. */
  rejected(credentials: Credentials): void {
    this.#credentials.reject(credentials);
  }

  #createAgent(credentials: Credentials): ApiAgent {
    const { connectMs, tlsHandshakeMs, idleMs } = this.#timeouts;
    const target = endpointOf(this.server);
    const { insecure, serverName = '' } = this.#connection.config.tlsClientConfig;
    const context =
      this.server.protocol === 'https:'
        ? secureContext(this.#connection, credentials.certificate)
        : undefined;
    const open = async (signal: AbortSignal): Promise<Socket> => {
      const socket = await withTimeout(
        connectMs,
        signal,
        `dial tcp ${this.server.host}: i/o timeout`,
        (limit) =>
          this.#isPlainProxy()
            ? openConnection(endpointOf(this.#proxyUrl()), undefined, limit)
            : openConnection(target, this.#proxy, limit),
      );
      if (!context) return socket;
      const servername = serverName || (isIP(target.host) === 0 ? target.host : '');
      const options = {
        secureContext: context,
        host: target.host,
        servername,
        rejectUnauthorized: !insecure,
      };
      return withTimeout(tlsHandshakeMs, signal, 'net/http: TLS handshake timeout', (limit) =>
        startTls(socket, options, limit),
      );
    };
    return new ApiAgent({ keepAlive: true, timeout: idleMs, maxFreeSockets: 500 }, open);
  }

  /** An HTTP proxy for an unencrypted server gets the requests themselves instead of opening a tunnel. */
  #isPlainProxy(): boolean {
    return (
      this.server.protocol === 'http:' && this.#proxy !== undefined && this.#proxy.protocol !== 'socks5:'
    );
  }

  #proxyUrl(): URL {
    return this.#proxy ?? this.server;
  }

  /** Sends a request and resolves with the headers of the answer. Fails only when there is no answer. */
  async send(request: HttpRequest): Promise<HttpResponse> {
    const url = this.url(request.path, request.query);
    try {
      return await this.#attempt(request, url);
    } catch (error) {
      // The server may close an idle connection just when it is used again.
      if (request.method !== 'GET' || !(error instanceof StaleConnection))
        throw requestError(request, url, error);
    }
    try {
      return await this.#attempt(request, url);
    } catch (error) {
      throw requestError(request, url, error);
    }
  }

  async #attempt(request: HttpRequest, url: URL): Promise<HttpResponse> {
    const { agent, credentials } = await this.prepare();
    const compress = this.#connection.config.disableCompression !== true;
    const headers: Record<string, string | string[]> = {
      Host: url.host,
      Accept: 'application/json',
      ...(compress ? { 'Accept-Encoding': 'gzip' } : {}),
      ...(credentials.authorization === undefined ? {} : { Authorization: credentials.authorization }),
    };
    for (const [name, value] of Object.entries(request.headers ?? {}))
      headers[name] = typeof value === 'string' ? value : [...value];
    if (request.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(request.body));
    if (this.#isPlainProxy()) {
      const login = proxyAuthorization(this.#proxyUrl());
      if (login !== undefined) headers['Proxy-Authorization'] = login;
    }
    const path = this.#isPlainProxy() ? url.href : url.pathname + url.search;
    const response = await exchange({ method: request.method, path, headers, agent }, request);
    if (response.statusCode === 401) this.#credentials.reject(credentials);
    return {
      statusCode: response.statusCode ?? 0,
      headers: response.headers,
      body: response.headers['content-encoding'] === 'gzip' ? gunzip(response) : response,
    };
  }
}

/** Marks a failure on a connection that had been used before. */
class StaleConnection extends Error {}

function exchange(
  options: { method: string; path: string; headers: Record<string, string | string[]>; agent: Agent },
  { body, signal }: HttpRequest,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const request = httpRequest(options);
    const onAbort = (): void => {
      request.destroy(signal.reason instanceof Error ? signal.reason : new Error('context canceled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.once('close', () => signal.removeEventListener('abort', onAbort));
    request.on('error', (error: NodeJS.ErrnoException) => {
      const stale = request.reusedSocket && error.code === 'ECONNRESET';
      reject(stale ? new StaleConnection(error.message, { cause: error }) : error);
    });
    request.once('response', resolve);
    request.end(body);
  });
}

/** Unpacks an answer. Destroying the result also ends the request. */
function gunzip(response: IncomingMessage): Readable {
  const unpacked = createGunzip();
  response.once('error', (error) => unpacked.destroy(error));
  unpacked.once('close', () => response.destroy());
  return response.pipe(unpacked);
}

async function withTimeout<T>(
  milliseconds: number,
  signal: AbortSignal,
  message: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController();
  const onAbort = (): void => limit.abort(signal.reason);
  const timer = setTimeout(() => limit.abort(new ArgoError('TIMEOUT', message)), milliseconds);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await work(limit.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/** Without a scheme a server with TLS settings is reached over HTTPS, and others over HTTP, as in client-go. */
function serverUrl({ server, config }: ClusterConnection): URL {
  const { insecure, caData = '', certData = '' } = config.tlsClientConfig;
  const host = server === '' ? 'localhost' : server;
  if (/^https?:\/\/[^/]/.test(host) && URL.canParse(host)) return new URL(host);
  const guessed = `${insecure || caData !== '' || certData !== '' ? 'https' : 'http'}://${host}`;
  if (host.includes('://') || !URL.canParse(guessed) || !['', '/'].includes(new URL(guessed).pathname))
    throw new ArgoError('CONFIG_INVALID', `host must be a URL or a host:port pair: ${JSON.stringify(host)}`);
  return new URL(guessed);
}

let systemRoots: string[] | undefined;

/** Go programs trust the certificates of the operating system, Node only its own list. */
function trustedRoots(): string[] {
  systemRoots ??= [...new Set([...getCACertificates('system'), ...rootCertificates])];
  return systemRoots;
}

function secureContext(
  { config }: ClusterConnection,
  certificate: Credentials['certificate'],
): SecureContext {
  const { insecure, caData = '' } = config.tlsClientConfig;
  if (insecure && caData !== '')
    throw new ArgoError(
      'CONFIG_INVALID',
      'specifying a root certificates file with the insecure flag is not allowed',
    );
  const ca = caData === '' ? undefined : Buffer.from(caData, 'base64').toString('utf8');
  if (ca !== undefined && !ca.includes('-----BEGIN CERTIFICATE-----'))
    throw new ArgoError(
      'CONFIG_INVALID',
      'unable to load root certificates: unable to parse bytes as PEM block',
    );
  try {
    return createSecureContext({
      ca: ca ?? (insecure ? undefined : trustedRoots()),
      ...(certificate ?? {}),
      minVersion: 'TLSv1.2',
    });
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `tls: failed to use the certificates: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** True when the connection broke before or while the server answered. Another attempt may succeed. */
export function isConnectionReset(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause ?? error) : undefined;
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  return code === 'ECONNRESET' || code === 'EPIPE';
}

function requestError(request: HttpRequest, url: URL, error: unknown): ArgoError {
  const cause = error instanceof StaleConnection ? error.cause : error;
  if (cause instanceof ArgoError && cause.code !== 'UNAVAILABLE' && cause.code !== 'TIMEOUT') return cause;
  const reason = request.signal.aborted ? 'context canceled' : networkMessage(cause);
  const verb = request.method.charAt(0) + request.method.slice(1).toLowerCase();
  const code = request.signal.aborted ? 'ABORTED' : 'UNAVAILABLE';
  return new ArgoError(code, `${verb} "${url.href}": ${reason}`, { cause });
}

const SYSCALL_ERRORS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connection refused',
  EHOSTUNREACH: 'no route to host',
  ENETUNREACH: 'network is unreachable',
  ETIMEDOUT: 'connection timed out',
};

const UNKNOWN_AUTHORITY = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/** Says what went wrong in the words of Go, because users and retry rules know those. */
function networkMessage(error: unknown): string {
  // Node tries all addresses of a name and reports every failure; Go shows the first.
  const first = error instanceof AggregateError ? error.errors[0] : error;
  if (!(first instanceof Error)) return errorMessage(first);
  const {
    code = '',
    address,
    port,
    hostname,
  } = first as NodeJS.ErrnoException & {
    address?: string;
    port?: number;
    hostname?: string;
  };
  const verify = 'tls: failed to verify certificate: x509: ';
  if (SYSCALL_ERRORS[code] !== undefined) {
    const target = address?.includes(':') ? `[${address}]` : address;
    return `dial tcp ${target}:${port}: connect: ${SYSCALL_ERRORS[code]}`;
  }
  if (code === 'ENOTFOUND') return `dial tcp: lookup ${hostname}: no such host`;
  if (code === 'EAI_AGAIN') return `dial tcp: lookup ${hostname}: server misbehaving`;
  if (code === 'ECONNRESET')
    return first.message === 'socket hang up' ? 'EOF' : 'read: connection reset by peer';
  if (code === 'EPIPE') return 'write: broken pipe';
  if (code === 'CERT_HAS_EXPIRED') return `${verify}certificate has expired or is not yet valid`;
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return verify + first.message;
  if (UNKNOWN_AUTHORITY.has(code)) return `${verify}certificate signed by unknown authority`;
  return first.message;
}
