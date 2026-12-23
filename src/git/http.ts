/**
 * HTTP requests to repositories, registries and token endpoints: custom certificate authorities, client
 * certificates, HTTP and SOCKS5 proxies, limits for redirects, time and size.
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { connect as connectTcp, isIP, type Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { createGunzip } from 'node:zlib';
import { ArgoError, type ArgoErrorCode, errorMessage } from '../errors.ts';
import { type JsonObject, parseJsonObject } from '../json/index.ts';
import { type ProxySettings, proxyFor } from './proxy.ts';

/** How the server and the client prove who they are. */
export interface TlsSettings {
  /** Certificate authorities in PEM format that replace the built-in ones. */
  ca?: string | undefined;
  /** Client certificate in PEM format; only used together with `key`. */
  cert?: string | undefined;
  /** Key of the client certificate in PEM format. */
  key?: string | undefined;
  /** Accept any server certificate. */
  insecure?: boolean | undefined;
}

/** A request for {@link sendRequest}. */
export interface HttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  tls?: TlsSettings;
  proxy?: ProxySettings;
  /** Number of redirects to follow; 0 returns the redirect itself. The default is 10, like in Go. */
  maxRedirects?: number;
  /** Decides whether a redirect to this URL may be followed; every `http` and `https` URL by default. */
  isRedirectAllowed?: (url: URL) => boolean;
  /** Drops credentials on a redirect to a subdomain too, and not only for another host. */
  isStrictOrigin?: boolean;
  /** Limit for the whole request including the body; 0 means none. */
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

/** The answer to a request. The body must be read or destroyed. */
export interface HttpResponse {
  status: number;
  /** The status with its reason, for example `404 Not Found`. */
  statusText: string;
  /** Header fields by lower-case name. */
  headers: Record<string, string | undefined>;
  /** The URL after redirects. */
  url: string;
  body: Readable;
  /** Aborted by the caller or by the time limit; the body then ends with an error. */
  signal: AbortSignal;
}

/** Sends a request and returns once the head of the answer has arrived. Throws UNAVAILABLE when that fails. */
export async function sendRequest(request: HttpRequest): Promise<HttpResponse> {
  const { method = 'GET', maxRedirects = 10, timeoutMs = 0 } = request;
  const signals = [request.signal, timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined];
  const signal = AbortSignal.any(signals.filter((entry) => entry !== undefined));
  let url = parseHttpUrl(request.url);
  let current: HttpRequest = { ...request, method };
  for (let redirects = 0; ; redirects++) {
    let response: IncomingMessage;
    try {
      response = await sendOnce(url, current, signal);
    } catch (error) {
      throw toArgoError(error, method, url, signal);
    }
    const location = response.headers.location;
    const isRedirect = [301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && location !== undefined;
    if (!isRedirect || maxRedirects === 0) return toResponse(response, url, signal);
    response.destroy();
    if (redirects >= maxRedirects) {
      throw new ArgoError(
        'UNAVAILABLE',
        `${goMethod(method)} "${safeUrl(url)}": stopped after ${maxRedirects} redirects`,
      );
    }
    const target = parseHttpUrl(new URL(location, url).href);
    if (request.isRedirectAllowed && !request.isRedirectAllowed(target)) {
      throw new ArgoError('PERMISSION_DENIED', `redirect to "${safeUrl(target)}" is not allowed`);
    }
    current = redirected(current, response.statusCode ?? 0, url, target);
    url = target;
  }
}

/** Reads a body completely; throws FAILED_PRECONDITION when it is larger than `maxBytes`. */
export async function readBody(response: HttpResponse, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) {
        throw new ArgoError(
          'FAILED_PRECONDITION',
          `response is larger than the maximum of ${maxBytes} bytes`,
        );
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ArgoError) throw error;
    const { code, text } = describeError(error, response.signal);
    throw new ArgoError(code, text, { cause: error });
  }
  return Buffer.concat(chunks);
}

/** The header for HTTP basic authentication. */
export const basicAuth = (username: string, password: string): string =>
  `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

function parseHttpUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', 'invalid URL', { cause: error });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ArgoError('INVALID_ARGUMENT', `unsupported protocol scheme "${url.protocol.slice(0, -1)}"`);
  }
  return url;
}

/** Changes a request for its redirect: credentials stay with their host, and a POST may become a GET. */
function redirected(request: HttpRequest, status: number, from: URL, to: URL): HttpRequest {
  const { body, ...rest } = request;
  const keepsBody = status === 307 || status === 308 || request.method === 'GET' || request.method === 'HEAD';
  const keepsCredentials = request.isStrictOrigin ? from.origin === to.origin : isSameSite(from, to);
  const headers = Object.entries(request.headers ?? {}).filter(
    ([name]) => keepsCredentials || !/^(?:authorization|cookie|www-authenticate)$/i.test(name),
  );
  return {
    ...rest,
    method: keepsBody ? (request.method ?? 'GET') : 'GET',
    headers: Object.fromEntries(headers),
    ...(keepsBody && body !== undefined ? { body } : {}),
  };
}

/** True when credentials for `from` may also be sent to `to`: the same host or a subdomain of it, never in clear. */
function isSameSite(from: URL, to: URL): boolean {
  if (from.protocol === 'https:' && to.protocol === 'http:') return false;
  if (from.port !== to.port && from.protocol === to.protocol) return false;
  return (
    to.hostname === from.hostname || (isIP(to.hostname) === 0 && to.hostname.endsWith(`.${from.hostname}`))
  );
}

function toResponse(message: IncomingMessage, url: URL, signal: AbortSignal): HttpResponse {
  const headers: HttpResponse['headers'] = Object.create(null);
  for (const [name, value] of Object.entries(message.headers)) {
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  let body: Readable = message;
  if (headers['content-encoding'] === 'gzip') {
    const gunzip = createGunzip();
    message.on('error', (error) => gunzip.destroy(error));
    gunzip.on('close', () => message.destroy());
    body = message.pipe(gunzip);
  }
  const status = message.statusCode ?? 0;
  const statusText = `${status} ${message.statusMessage ?? ''}`.trimEnd();
  return { status, statusText, headers, url: url.href, body, signal };
}

/** A server that sends nothing for so long will not do so later. */
const MAX_SILENCE_MS = 120_000;

async function sendOnce(url: URL, request: HttpRequest, signal: AbortSignal): Promise<IncomingMessage> {
  const proxy = proxyFor(url, request.proxy);
  const proxyUrl = proxy === undefined ? undefined : new URL(proxy);
  const isPlainProxied = proxyUrl?.protocol.startsWith('http') === true && url.protocol === 'http:';
  const socket = await openSocket(url, proxyUrl, isPlainProxied, request.tls ?? {}, signal);
  socket.setTimeout(MAX_SILENCE_MS, () => {
    socket.destroy(Object.assign(new Error('i/o timeout'), { code: 'ETIMEDOUT' }));
  });
  const headers: Record<string, string> = {
    host: url.host,
    'accept-encoding': 'gzip',
    ...lowerCaseNames(request.headers ?? {}),
  };
  if (isPlainProxied && proxyUrl) Object.assign(headers, proxyAuthorization(proxyUrl));
  if (url.username !== '' && !('authorization' in headers)) {
    headers['authorization'] = basicAuth(decodeURIComponent(url.username), decodeURIComponent(url.password));
  }
  if (request.body !== undefined) headers['content-length'] = String(Buffer.byteLength(request.body));
  return new Promise((resolve, reject) => {
    const path = `${url.pathname}${url.search}`;
    const sent = httpRequest({
      method: request.method,
      path: isPlainProxied ? `http://${url.host}${path}` : path,
      headers: { ...headers, connection: 'close' },
      createConnection: () => socket,
      signal,
    });
    sent.once('response', resolve);
    // Errors after the head are reported by the response.
    sent.on('error', reject);
    sent.end(request.body);
  });
}

const lowerCaseNames = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

function proxyAuthorization(proxy: URL): Record<string, string> {
  if (proxy.username === '') return {};
  const credentials = basicAuth(decodeURIComponent(proxy.username), decodeURIComponent(proxy.password));
  return { 'proxy-authorization': credentials };
}

/** Opens the connection a request is sent over, through the proxy if there is one. */
async function openSocket(
  url: URL,
  proxy: URL | undefined,
  isPlainProxied: boolean,
  tls: TlsSettings,
  signal: AbortSignal,
): Promise<Socket> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  let socket: Socket;
  if (proxy === undefined) {
    socket = await connectSocket(host, port, signal);
  } else {
    socket = await connectSocket(
      proxy.hostname.replace(/^\[|\]$/g, ''),
      Number(proxy.port || defaultPort(proxy)),
      signal,
    );
    try {
      if (proxy.protocol === 'https:') socket = await startTls(socket, proxy.hostname, {}, signal);
      if (proxy.protocol.startsWith('socks')) await openSocksTunnel(socket, proxy, host, port, signal);
      else if (!isPlainProxied) await openHttpTunnel(socket, proxy, host, port, signal);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
  return url.protocol === 'https:' ? startTls(socket, host, tls, signal) : socket;
}

const defaultPort = (proxy: URL): number =>
  proxy.protocol === 'https:' ? 443 : proxy.protocol === 'http:' ? 80 : 1080;

function connectSocket(host: string, port: number, signal: AbortSignal): Promise<Socket> {
  const socket = connectTcp({ host, port, signal });
  return settled(socket, 'connect', signal);
}

function startTls(socket: Socket, host: string, tls: TlsSettings, signal: AbortSignal): Promise<TLSSocket> {
  const secure = connectTls({
    socket,
    ALPNProtocols: ['http/1.1'],
    rejectUnauthorized: !tls.insecure,
    ...(isIP(host) === 0 ? { servername: host } : { host }),
    ...(tls.ca ? { ca: tls.ca } : {}),
    ...(tls.cert && tls.key ? { cert: tls.cert, key: tls.key } : {}),
  });
  return settled(secure, 'secureConnect', signal);
}

/** Resolves with the socket after `event`; destroys it and rejects on an error or an abort. */
function settled<T extends Socket>(socket: T, event: string, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = (action: () => void): void => {
      signal.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener(event, onReady);
      action();
    };
    const fail = (error: unknown): void =>
      done(() => {
        socket.on('error', () => {});
        socket.destroy();
        reject(error);
      });
    const onReady = (): void => done(() => resolve(socket));
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(Object.assign(new Error('EOF'), { code: 'ECONNRESET' }));
    const onAbort = (): void => fail(signal.reason);
    socket.once(event, onReady);
    socket.once('error', onError);
    socket.once('close', onClose);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reads from a socket until `parse` returns a value; the bytes after the parsed ones are put back. */
async function readUntil<T>(
  socket: Socket,
  signal: AbortSignal,
  parse: (data: Buffer) => { value: T; length: number } | undefined,
): Promise<T> {
  let data: Buffer = Buffer.alloc(0);
  for (;;) {
    const result = parse(data);
    if (result) {
      if (data.length > result.length) socket.unshift(data.subarray(result.length));
      return result.value;
    }
    if (data.length > 65_536) throw new Error('proxy sent too much data');
    const chunk = socket.read() as Buffer | null;
    if (chunk === null) await settled(socket, 'readable', signal);
    else data = Buffer.concat([data, chunk]);
  }
}

async function openHttpTunnel(
  socket: Socket,
  proxy: URL,
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<void> {
  const target = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
  for (const [name, value] of Object.entries(proxyAuthorization(proxy))) lines.push(`${name}: ${value}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const status = await readUntil(socket, signal, (data) => {
    const end = data.indexOf('\r\n\r\n');
    if (end < 0) return undefined;
    return { value: data.toString('latin1', 0, data.indexOf('\r\n')), length: end + 4 };
  });
  const [, code, text] = /^HTTP\/1\.[01] ([0-9]{3}) ?(.*)$/.exec(status) ?? [];
  if (code !== '200') throw new Error(text || `proxy answered ${code ?? 'with invalid data'}`);
}

/** The client side of RFC 1928 and RFC 1929; the proxy resolves the host name. */
async function openSocksTunnel(
  socket: Socket,
  proxy: URL,
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<void> {
  const exact = (length: number) => (data: Buffer) =>
    data.length < length ? undefined : { value: data.subarray(0, length), length };
  const hasCredentials = proxy.username !== '';
  socket.write(Buffer.from(hasCredentials ? [5, 2, 0, 2] : [5, 1, 0]));
  const method = (await readUntil(socket, signal, exact(2)))[1];
  if (method === 2 && hasCredentials) {
    const user = Buffer.from(decodeURIComponent(proxy.username));
    const password = Buffer.from(decodeURIComponent(proxy.password));
    if (user.length > 255 || password.length > 255)
      throw new Error('socks connect: invalid username/password');
    socket.write(
      Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]),
    );
    if ((await readUntil(socket, signal, exact(2)))[1] !== 0) {
      throw new Error('socks connect: username/password authentication failed');
    }
  } else if (method !== 0) {
    throw new Error('socks connect: no acceptable authentication methods');
  }
  const name = Buffer.from(host);
  if (name.length > 255) throw new Error('socks connect: FQDN too long');
  socket.write(
    Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]),
  );
  const reply = await readUntil(socket, signal, (data) => {
    if (data.length < 5) return undefined;
    const addressLength = data[3] === 1 ? 4 : data[3] === 4 ? 16 : 1 + (data[4] ?? 0);
    const length = 6 + addressLength;
    return data.length < length ? undefined : { value: data[1] ?? 1, length };
  });
  if (reply !== 0) throw new Error(`socks connect: request failed with code ${reply}`);
}

function toArgoError(error: unknown, method: string, url: URL, signal: AbortSignal): ArgoError {
  if (error instanceof ArgoError) return error;
  const { code, text } = describeError(error, signal);
  return new ArgoError(code, `${goMethod(method)} "${safeUrl(url)}": ${text}`, { cause: error });
}

interface NetworkError {
  code: ArgoErrorCode;
  text: string;
}

/** Tells a time limit from a caller that gave up. */
const describeAbort = (reason: unknown): NetworkError =>
  reason instanceof Error && reason.name === 'TimeoutError'
    ? { code: 'TIMEOUT', text: 'context deadline exceeded (Client.Timeout exceeded while awaiting headers)' }
    : { code: 'ABORTED', text: 'context canceled' };

const describeError = (error: unknown, signal: AbortSignal): NetworkError =>
  signal.aborted ? describeAbort(signal.reason) : { code: 'UNAVAILABLE', text: goErrorText(error) };

/** Go names the method of a failed request in title case. */
const goMethod = (method: string): string => method.charAt(0) + method.slice(1).toLowerCase();

/** The URL as Go prints it in errors: without the password. */
function safeUrl(url: URL): string {
  const copy = new URL(url);
  if (copy.password !== '') copy.password = '***';
  return copy.href;
}

const UNKNOWN_AUTHORITY = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** Describes a network error in the words of Go, which users of Argo CD know and search for. */
function goErrorText(error: unknown): string {
  const { code, address, port, hostname: name, reason } = error as Partial<Record<string, unknown>>;
  if (UNKNOWN_AUTHORITY.has(String(code))) {
    return 'tls: failed to verify certificate: x509: certificate signed by unknown authority';
  }
  switch (code) {
    case 'CERT_HAS_EXPIRED':
    case 'CERT_NOT_YET_VALID':
      return 'tls: failed to verify certificate: x509: certificate has expired or is not yet valid';
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `tls: failed to verify certificate: x509: ${String(reason)}`;
    case 'ECONNREFUSED':
      return `dial tcp ${isIP(String(address)) === 6 ? `[${address}]` : address}:${port}: connect: connection refused`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `dial tcp: lookup ${String(name)}: no such host`;
    case 'ECONNRESET':
      return error instanceof Error && error.message === 'read ECONNRESET'
        ? 'read: connection reset by peer'
        : 'EOF';
    default:
      return error instanceof AggregateError ? goErrorText(error.errors[0]) : errorMessage(error);
  }
}

/** Limit for the size of small answers such as tokens and error texts. */
const MAX_SMALL_BODY_BYTES = 4 * 1024 * 1024;

/** The first part of the body of a failed request as text, for its error message. */
export async function readErrorText(response: HttpResponse, maxLength = 1024): Promise<string> {
  const body = await readBody(response, MAX_SMALL_BODY_BYTES).catch(() => Buffer.alloc(0));
  return body.toString('utf8').slice(0, maxLength).trim();
}

/** Reads a small JSON object, for example the answer of a token endpoint. */
export async function readJsonObject(response: HttpResponse): Promise<JsonObject> {
  return parseJsonObject((await readBody(response, MAX_SMALL_BODY_BYTES)).toString('utf8'));
}
