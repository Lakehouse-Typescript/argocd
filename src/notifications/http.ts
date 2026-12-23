/** HTTP requests with the bytes that Go's `net/http` sends: order and spelling of the headers, redirects, proxies. */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP, type Socket } from 'node:net';
import { type ConnectionOptions, getCACertificates } from 'node:tls';
import { domainToASCII } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  endpointOf,
  openConnection,
  proxyAuthorization,
  proxyFromEnvironment,
  startTls,
} from '../cluster/proxy.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { certificatesFor, trustPathsFromEnv } from '../git/certs.ts';
import { quote } from '../gotemplate/strconv.ts';
import { formatUrl, parseUrl, queryEscape, type Url } from '../gotemplate/url.ts';
import type { Logger } from '../log.ts';

/** Go follows at most this many redirects. */
const MAX_REDIRECTS = 10;
/** The original waits forever; a server that never answers must not block a worker here. */
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** A header field with its name and value. */
export type Header = readonly [name: string, value: string];

/** A request for {@link HttpClient}. */
export interface HttpRequest {
  method: string;
  url: string;
  /** Header fields; the order does not matter. `Host` and `Content-Length` are ignored, like in Go. */
  headers?: readonly Header[];
  /** An empty text is sent like a stream of unknown length, unless the method usually has no body. */
  body?: string | undefined;
}

/** The answer to a request. */
export interface HttpResponse {
  status: number;
  /** The status with its reason, for example `404 Not Found`. */
  statusText: string;
  /** Header fields by lower-case name. */
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body: string;
}

/** What the clients of all services share. */
export interface HttpSettings {
  logger: Logger;
  /** Where the proxy settings are read from. */
  env: NodeJS.ProcessEnv;
  /** Certificate authorities (PEM) for a host with its port, or `undefined` for those of the system. */
  certificatesFor?: ((host: string) => Promise<string | undefined>) | undefined;
  /** Opens the connections instead of the built-in code, for tests. */
  connect?: ((url: URL, signal: AbortSignal) => Promise<Socket>) | undefined;
  timeoutMs?: number;
}

/** Settings of the connections to the services: proxies from the environment and the certificates of Argo CD. */
export const httpSettings = (custom: Partial<HttpSettings> = {}, logger: Logger): HttpSettings => {
  const { env = process.env } = custom;
  const paths = trustPathsFromEnv(env);
  return { logger, env, certificatesFor: (host) => certificatesFor(host, paths), ...custom };
};

/** Settings of one service. */
export interface HttpClientOptions {
  /** Accept any server certificate. */
  insecure?: boolean | undefined;
  /** Address of the service, for which its certificate authorities are looked up. */
  serviceUrl: string;
  timeoutMs?: number;
}

/** A request that got no answer. */
export class HttpError extends ArgoError {
  /** Whether another attempt can have another result. */
  readonly isTemporary: boolean;

  constructor(message: string, isTemporary: boolean, cause?: unknown) {
    super(isTemporary ? 'UNAVAILABLE' : 'INVALID_ARGUMENT', message, { cause });
    this.isTemporary = isTemporary;
  }
}

/** Sends the requests of one service. */
export class HttpClient {
  readonly #settings: HttpSettings;
  readonly #options: HttpClientOptions;
  #tls: Promise<ConnectionOptions> | undefined;

  constructor(settings: HttpSettings, options: HttpClientOptions) {
    this.#settings = settings;
    this.#options = options;
  }

  /** Sends a request and reads the whole answer. Throws an {@link HttpError}. */
  async send(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse> {
    const timeoutMs = this.#options.timeoutMs ?? this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const limited = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    // Node.js only sends methods in capital letters.
    let current = { ...request, method: request.method.toUpperCase() };
    const first = requestUrl(request.method, request.url);
    let url = first;
    let referer: Header[] = [];
    for (let redirects = 0; ; redirects++) {
      const headers = [...(current.headers ?? []), ...referer];
      const response = await this.#sendOnce(url, { ...current, headers }, limited, signal);
      const location = response.headers['location'];
      if (![301, 302, 303, 307, 308].includes(response.status) || typeof location !== 'string')
        return response;
      if (redirects + 1 >= MAX_REDIRECTS) {
        throw new HttpError(
          `${failure(request.method, url)}: stopped after ${MAX_REDIRECTS} redirects`,
          false,
        );
      }
      const target = requestUrl(current.method, new URL(location, new URL(formatUrl(url))).href);
      current = redirected(current, response.status, first, target);
      referer = refererOf(url, target, current);
      url = target;
    }
  }

  async #sendOnce(
    url: Url,
    request: HttpRequest,
    limited: AbortSignal,
    signal: AbortSignal,
  ): Promise<HttpResponse> {
    const { logger } = this.#settings;
    try {
      const headers = wireHeaders(url, request);
      const response = await this.#exchange(url, request, headers, limited);
      logger.debug(`${request.method} ${origin(url)}: ${response.statusText}`);
      return response;
    } catch (error) {
      if (signal.aborted) throw new ArgoError('ABORTED', 'operation was aborted', { cause: error });
      if (isArgoError(error, 'INVALID_ARGUMENT')) {
        throw new HttpError(`${failure(request.method, url)}: ${error.message}`, false, error);
      }
      const reason = limited.aborted ? 'context deadline exceeded' : errorMessage(error);
      throw new HttpError(`${failure(request.method, url)}: ${reason}`, !isCertificateError(error), error);
    }
  }

  async #exchange(
    url: Url,
    request: HttpRequest,
    headers: Header[],
    signal: AbortSignal,
  ): Promise<HttpResponse> {
    const target = new URL(origin(url));
    const { connect, env } = this.#settings;
    const proxy = connect ? undefined : proxyFromEnvironment(target, env);
    const isForwarded = target.protocol === 'http:' && proxy !== undefined && proxy.protocol !== 'socks5:';
    if (isForwarded) {
      const authorization = proxyAuthorization(proxy);
      if (authorization !== undefined) headers.push(['Proxy-Authorization', authorization]);
    }
    let socket: Socket;
    if (connect) socket = await connect(target, signal);
    else if (isForwarded) socket = await openConnection(endpointOf(proxy), undefined, signal);
    else socket = await openConnection(endpointOf(target), proxy, signal);
    if (target.protocol === 'https:' && !connect) {
      const { host } = endpointOf(target);
      const tls = await (this.#tls ??= this.#tlsOptions());
      socket = await startTls(socket, { ...tls, host, servername: isIP(host) === 0 ? host : '' }, signal);
    }
    const path = requestPath(url);
    return roundTrip(socket, request, isForwarded ? origin(url) + path : path, headers, signal);
  }

  async #tlsOptions(): Promise<ConnectionOptions> {
    if (this.#options.insecure) return { rejectUnauthorized: false };
    const { host } = parseUrl(this.#options.serviceUrl);
    const custom = await this.#settings.certificatesFor?.(host).catch(() => undefined);
    return { ca: custom ?? systemCertificates(), ALPNProtocols: ['http/1.1'] };
  }
}

let systemRoots: string[] | undefined;

/** The certificate authorities that the system and Node.js trust. */
export function systemCertificates(): string[] {
  systemRoots ??= [...new Set([...getCACertificates('system'), ...getCACertificates('default')])];
  return systemRoots;
}

const isCertificateError = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  /CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS/.test(String((error as NodeJS.ErrnoException).code));

/** Go's prefix of errors, without the path and the query of the URL: some services have their secret there. */
const failure = (method: string, url: Url): string => failurePrefix(method, origin(url));

const failurePrefix = (method: string, url: string): string =>
  `${method.charAt(0).toUpperCase()}${method.slice(1).toLowerCase()} ${quote(url)}`;

const origin = (url: Url): string => `${url.scheme}://${asciiHost(url.host)}`;

function asciiHost(host: string): string {
  if (/^[\x00-\x7f]*$/.test(host)) return host;
  const [, name = '', port = ''] = /^(.*?)(:\d*)?$/.exec(host) ?? [];
  return domainToASCII(name) + port;
}

function requestUrl(method: string, text: string): Url {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
    throw new HttpError(`net/http: invalid method ${quote(method)}`, false);
  }
  let url: Url;
  try {
    url = parseUrl(text);
  } catch (error) {
    // The message of the parser has the URL, which may hold a secret.
    throw new HttpError('invalid URL', false, error);
  }
  const problem =
    url.scheme !== 'http' && url.scheme !== 'https'
      ? `unsupported protocol scheme ${quote(url.scheme)}`
      : url.host === ''
        ? 'http: no Host in request URL'
        : URL.canParse(origin(url))
          ? undefined
          : 'invalid URL';
  if (problem === undefined) return url;
  throw new HttpError(`${failurePrefix(method, url.scheme === '' ? '' : origin(url))}: ${problem}`, false);
}

/** Path and query as they are in the first line of the request. */
function requestPath(url: Url): string {
  const text = formatUrl({ ...url, userinfo: undefined, fragment: '' });
  const path = text.replace(/^[^:]*:\/\/[^/?#]*/, '');
  // Go leaves spaces in the query as they are, which no server understands.
  return latin1(path.startsWith('/') ? path : `/${path}`).replaceAll(' ', '%20');
}

/** Spells a header name like Go: `x-api-key` becomes `X-Api-Key`. */
export const canonicalName = (name: string): string =>
  isToken(name) ? name.toLowerCase().replace(/(?:^|-)[a-z]/g, (match) => match.toUpperCase()) : name;

const isToken = (name: string): boolean => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);

const BODYLESS_METHODS = ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'PROPFIND', 'SEARCH'];

/** The header fields in the order in which Go writes them. */
function wireHeaders(url: Url, request: HttpRequest): Header[] {
  const fields = new Map<string, string[]>();
  for (const [name, value] of request.headers ?? []) {
    if (!isToken(name))
      throw new ArgoError('INVALID_ARGUMENT', `net/http: invalid header field name ${quote(name)}`);
    // The value is not in the message, as it may be secret.
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `net/http: invalid header field value for ${quote(canonicalName(name))}`,
      );
    }
    const key = canonicalName(name);
    fields.set(key, [...(fields.get(key) ?? []), value]);
  }
  if (url.userinfo !== undefined && !fields.has('Authorization')) {
    fields.set('Authorization', [`Basic ${Buffer.from(userinfoText(url.userinfo)).toString('base64')}`]);
  }
  const result: Header[] = [['Host', asciiHost(url.host)]];
  const agent = fields.get('User-Agent')?.[0] ?? 'Go-http-client/1.1';
  if (agent !== '') result.push(['User-Agent', agent]);
  const length = Buffer.byteLength(request.body ?? '');
  if (request.body === '' && !BODYLESS_METHODS.includes(request.method)) {
    result.push(['Transfer-Encoding', 'chunked']);
  } else if (length > 0 || ['POST', 'PUT', 'PATCH'].includes(request.method)) {
    result.push(['Content-Length', String(length)]);
  }
  const written = ['Host', 'User-Agent', 'Content-Length', 'Transfer-Encoding', 'Trailer'];
  for (const name of [...fields.keys()].sort()) {
    if (written.includes(name)) continue;
    for (const value of fields.get(name) ?? []) result.push([name, value.trim()]);
  }
  if (!fields.has('Accept-Encoding') && !fields.has('Range') && request.method !== 'HEAD') {
    result.push(['Accept-Encoding', 'gzip']);
  }
  return result;
}

const userinfoText = (userinfo: string): string => {
  const [user = '', ...password] = userinfo.split(':');
  return `${decodeURIComponent(user)}:${decodeURIComponent(password.join(':'))}`;
};

const CREDENTIALS = /^(?:authorization|www-authenticate|cookie2?|proxy-authorization|proxy-authenticate)$/i;
const BODY_HEADERS = /^content-(?:encoding|language|location|type)$/i;

/** The request that follows a redirect. Credentials stay with their host, and a POST may become a GET. */
function redirected(request: HttpRequest, status: number, first: Url, to: Url): HttpRequest {
  const keepsBody = status === 307 || status === 308;
  const keepsMethod = keepsBody || request.method === 'GET' || request.method === 'HEAD';
  const [firstHost, host] = [first, to].map((url) => new URL(origin(url)).hostname);
  const keepsCredentials = host === firstHost || host?.endsWith(`.${firstHost}`);
  const headers = (request.headers ?? []).filter(
    ([name]) => (keepsCredentials || !CREDENTIALS.test(name)) && (keepsBody || !BODY_HEADERS.test(name)),
  );
  return {
    method: keepsMethod ? request.method : 'GET',
    url: formatUrl(to),
    headers,
    body: keepsBody ? request.body : undefined,
  };
}

/** Go names the page it comes from, except when a secure page leads to an insecure one. */
function refererOf(from: Url, to: Url, request: HttpRequest): Header[] {
  const isSet = request.headers?.some(([name]) => /^referer$/i.test(name));
  if (isSet || (from.scheme === 'https' && to.scheme === 'http')) return [];
  return [['Referer', formatUrl({ ...from, userinfo: undefined, fragment: '' })]];
}

/** Writes the request to a connection, reads the answer and closes the connection. */
async function roundTrip(
  socket: Socket,
  request: HttpRequest,
  path: string,
  headers: readonly Header[],
  signal: AbortSignal,
): Promise<HttpResponse> {
  try {
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = httpRequest({
        method: request.method,
        path,
        createConnection: () => socket,
        signal,
        setHost: false,
      });
      const names = new Set(headers.map(([name]) => name));
      for (const name of names) {
        const values = headers.filter((header) => header[0] === name).map(([, value]) => latin1(value));
        outgoing.setHeader(name, values.length === 1 ? (values[0] ?? '') : values);
      }
      // Go does not send this field. It has to be there before it can be removed.
      if (!names.has('Connection')) outgoing.removeHeader('Connection');
      if (!names.has('Transfer-Encoding')) outgoing.removeHeader('Transfer-Encoding');
      outgoing.once('response', resolve).once('error', reject);
      // With a text, Node.js would write the header fields as UTF-8, too.
      outgoing.end(request.body ? Buffer.from(request.body) : undefined);
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of answer as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) throw new ArgoError('FAILED_PRECONDITION', 'the response is too large');
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    const isZipped = answer.headers['content-encoding'] === 'gzip' && data.length > 0;
    const body = isZipped ? gunzipSync(data, { maxOutputLength: MAX_RESPONSE_BYTES }) : data;
    return {
      status: answer.statusCode ?? 0,
      statusText: `${answer.statusCode} ${answer.statusMessage}`,
      headers: answer.headers,
      body: body.toString('utf8'),
    };
  } finally {
    socket.destroy();
  }
}

/** Node.js wants bytes as characters below 256. */
function latin1(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1');
}

/** The header for HTTP basic authentication. */
export const basicAuth = (username: string, password: string): Header => [
  'Authorization',
  `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
];

/** The header for a bearer token. */
export const bearer = (token: string): Header => ['Authorization', `Bearer ${token}`];

/** The content type of JSON bodies. */
export const JSON_CONTENT: Header = ['Content-Type', 'application/json'];

/** Encodes form values like `url.Values.Encode`: sorted by name. */
export function encodeForm(values: Iterable<readonly [string, string]>): string {
  return [...values]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${queryEscape(name)}=${queryEscape(value)}`)
    .join('&');
}
