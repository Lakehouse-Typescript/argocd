/** Requests to identity providers: over the proxy of the environment, with the certificates of the settings. */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { type ConnectionOptions, checkServerIdentity, getCACertificates } from 'node:tls';
import {
  endpointOf,
  openConnection,
  proxyAuthorization,
  proxyFromEnvironment,
  startTls,
} from '../cluster/proxy.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { ProviderTls } from '../settings/server-settings.ts';

/** One request to a provider. */
export interface ProviderRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

/** The answer of a provider. */
export interface ProviderResponse {
  readonly status: number;
  /** Status and reason, such as `404 Not Found`. */
  readonly statusText: string;
  readonly contentType: string;
  /** The target of a redirect. */
  readonly location: string | undefined;
  readonly body: string;
}

/** Sends one request, without following redirects. Fails only when there is no answer. */
export type SendRequest = (request: ProviderRequest) => Promise<ProviderResponse>;

/** How to connect to a provider. */
export interface HttpClientOptions {
  readonly tls?: ProviderTls | undefined;
  /** The only certificate that the server may show, as PEM or DER, besides being valid. */
  readonly pinnedCertificate?: Uint8Array | undefined;
  /** Sends requests here instead of to the host of their URL, as for the bundled Dex. */
  readonly server?: URL | undefined;
}

const CONNECT_TIMEOUT_MS = 30_000;
/** For the whole request. The original waits forever, and with it everybody who logs in. */
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_BODY = 16 * 1024 * 1024;
/** Requests until the last redirect is not followed anymore; Go counts them like this too. */
const MAX_REDIRECTS = 10;

let systemCertificates: string[] | undefined;

/** Go programs trust the certificates of the operating system, Node only its own list. */
function trustedCertificates(): string[] {
  systemCertificates ??= [...new Set([...getCACertificates('system'), ...getCACertificates('default')])];
  return systemCertificates;
}

/** The options of TLS connections to a provider. */
export function tlsOptions({ tls, pinnedCertificate }: HttpClientOptions): ConnectionOptions {
  return {
    ca: tls?.ca ?? trustedCertificates(),
    rejectUnauthorized: tls?.rejectUnauthorized ?? true,
    minVersion: 'TLSv1.2',
    ...(pinnedCertificate && {
      checkServerIdentity: (host, certificate) =>
        checkServerIdentity(host, certificate) ??
        (certificate.raw.equals(pinnedCertificate)
          ? undefined
          : new Error('dex server certificate does not match')),
    }),
  };
}

/** Creates a function that sends requests, each over its own connection. */
export function createSender(options: HttpClientOptions = {}): SendRequest {
  const connectionOptions = tlsOptions(options);
  const { server } = options;
  return async (request) => {
    const url = new URL(request.url);
    if (server) {
      url.protocol = server.protocol;
      url.host = server.host;
      url.port = server.port;
    }
    const limits = [AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(request.signal ? [request.signal] : [])];
    const signal = AbortSignal.any(limits);
    try {
      const proxy = proxyFromEnvironment(url);
      // HTTP proxies get unencrypted requests themselves; many of them only open tunnels for HTTPS.
      const plainProxy = url.protocol === 'http:' && proxy?.protocol !== 'socks5:' ? proxy : undefined;
      const socket = await connect(
        plainProxy ?? url,
        plainProxy ? undefined : proxy,
        connectionOptions,
        signal,
      );
      try {
        return await exchange(url, request, { socket, plainProxy, signal });
      } finally {
        socket.destroy();
      }
    } catch (error) {
      const isAborted = request.signal?.aborted === true;
      const reason = isAborted ? 'context canceled' : signal.aborted ? 'timeout' : errorMessage(error);
      const context = contextOf(request.method, withoutPassword(url));
      throw new ArgoError(isAborted ? 'ABORTED' : 'UNAVAILABLE', `${context}: ${reason}`, { cause: error });
    }
  };
}

const contextOf = (method: ProviderRequest['method'], url: string): string =>
  `${method === 'GET' ? 'Get' : 'Post'} ${quote(url)}`;

function withoutPassword(url: URL): string {
  const copy = new URL(url);
  if (copy.password !== '') copy.password = '***';
  return copy.href;
}

async function connect(
  url: URL,
  proxy: URL | undefined,
  options: ConnectionOptions,
  signal: AbortSignal,
): Promise<Socket> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new ArgoError('INVALID_ARGUMENT', `unsupported protocol scheme "${url.protocol.slice(0, -1)}"`);
  const target = endpointOf(url);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]);
  const socket = await openConnection(target, proxy, limit);
  if (url.protocol === 'http:') return socket;
  const servername = isIP(target.host) === 0 ? target.host : '';
  return startTls(socket, { ...options, host: target.host, servername }, limit);
}

interface Channel {
  readonly socket: Socket;
  /** The proxy at the other end of the socket, if it is one that reads the request. */
  readonly plainProxy: URL | undefined;
  readonly signal: AbortSignal;
}

function exchange(
  url: URL,
  { method, headers, body }: ProviderRequest,
  { socket, plainProxy, signal }: Channel,
): Promise<ProviderResponse> {
  const login = plainProxy && proxyAuthorization(plainProxy);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      method,
      path: plainProxy ? url.origin + url.pathname + url.search : url.pathname + url.search,
      headers: {
        Host: url.host,
        Connection: 'close',
        ...(login !== undefined && { 'Proxy-Authorization': login }),
        ...headers,
      },
      createConnection: () => socket,
      signal,
    });
    request.on('error', reject);
    request.on('response', (response) => {
      readBody(response).then(
        (text) =>
          resolve({
            status: response.statusCode ?? 0,
            statusText: `${response.statusCode} ${response.statusMessage}`,
            contentType: response.headers['content-type'] ?? '',
            location: response.headers.location,
            body: text,
          }),
        reject,
      );
    });
    request.end(body);
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ArgoError('UNAVAILABLE', 'the answer is too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Sends a request and follows redirects. Credentials only go to the host they are for and those below it. */
export async function sendFollowingRedirects(
  send: SendRequest,
  request: ProviderRequest,
): Promise<ProviderResponse> {
  let next = request;
  for (let count = 1; ; count++) {
    const response = await send(next);
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
    if (!isRedirect || response.location === undefined) return response;
    if (count === MAX_REDIRECTS) {
      const context = contextOf(next.method, response.location);
      throw new ArgoError('UNAVAILABLE', `${context}: stopped after ${MAX_REDIRECTS} redirects`);
    }
    next = redirected(next, request, response.status, response.location);
  }
}

function redirected(
  current: ProviderRequest,
  first: ProviderRequest,
  status: number,
  location: string,
): ProviderRequest {
  if (!URL.canParse(location, current.url))
    throw new ArgoError('UNAVAILABLE', 'failed to parse Location header of a redirect');
  const target = new URL(location, current.url);
  const source = new URL(first.url);
  const keepsCredentials =
    target.hostname === source.hostname || target.hostname.endsWith(`.${source.hostname}`);
  const { Authorization, 'Content-Type': contentType, ...headers } = current.headers ?? {};
  const { body, ...rest } = current;
  // Only these two statuses ask for the same request again.
  const keepsBody = status === 307 || status === 308;
  return {
    ...rest,
    method: keepsBody ? current.method : 'GET',
    url: target.href,
    ...(keepsBody && body !== undefined && { body }),
    headers: {
      ...headers,
      ...(keepsCredentials && Authorization !== undefined && { Authorization }),
      ...(keepsBody && contentType !== undefined && { 'Content-Type': contentType }),
    },
  };
}
