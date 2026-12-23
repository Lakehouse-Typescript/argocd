/** Connections with the API server, whose failures are described in the words of Go. */
import { X509Certificate } from 'node:crypto';
import { getServers } from 'node:dns';
import { connect as connectHttp2 } from 'node:http2';
import { isIP, type Socket } from 'node:net';
import { getCACertificates, type PeerCertificate, TLSSocket } from 'node:tls';
import { type Endpoint, openConnection, proxyFromEnvironment, startTls } from '../cluster/proxy.ts';
import type { Environment } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { goTime, RFC3339 } from '../gotemplate/time.ts';

/** How to check the server, and the certificate of the client. */
export interface TlsSettings {
  /** Accepts every certificate. */
  readonly isInsecure: boolean;
  /** Certificates as PEM that are trusted besides those of the system. */
  readonly ca?: string | undefined;
  readonly certificate?: { readonly cert: string; readonly key: string } | undefined;
}

/** What to connect with. */
export interface DialOptions {
  /** `host:port`; 443 is the default port. */
  readonly address: string;
  /** `undefined` for a connection without encryption. */
  readonly tls: TlsSettings | undefined;
  readonly protocol: 'h2' | 'http/1.1';
  readonly env: Environment;
  readonly signal: AbortSignal;
}

const failure = (message: string, cause?: unknown): ArgoError =>
  new ArgoError('UNAVAILABLE', message, { cause });

/** Splits `host:port`. */
export function parseAddress(address: string): Endpoint {
  const match = /^(?:\[([^\]]+)\]|([^:/[\]]+)|([0-9a-fA-F:.]+))(?::(\d{1,5}))?$/.exec(address);
  const host = match?.[1] ?? match?.[2] ?? match?.[3];
  const problem = addressProblem(address);
  if (host === undefined || problem !== undefined)
    throw new ArgoError('INVALID_ARGUMENT', `dial tcp: ${problem ?? `address ${address}: invalid`}`);
  return { host, port: Number(match?.[4] ?? 443) };
}

const MAX_PORT = 65_535;

/** What is wrong with `host:port`. */
export function addressProblem(address: string): string | undefined {
  if (/^\[[^\]]*\](:\d+)?$/.test(address)) return undefined;
  const [, port = '443', ...rest] = address.split(':');
  if (rest.length > 0) return `address ${address}: too many colons in address`;
  if (!/^\d+$/.test(port)) return `lookup tcp/${port}: unknown port`;
  return Number(port) > MAX_PORT ? `address ${port}: invalid port` : undefined;
}

/** What {@link testTls} finds out about a server. */
export interface TlsTest {
  readonly isTls: boolean;
  /** Why the certificate cannot be trusted. */
  readonly problem?: string;
}

/** Finds out whether a server uses TLS, and whether its certificate can be trusted. Throws when nobody answers. */
export async function testTls(address: string, env: Environment, signal: AbortSignal): Promise<TlsTest> {
  const attempt = async (tls: TlsSettings | undefined): Promise<string | undefined> => {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(TEST_TIMEOUT)]);
    try {
      const socket = await dial({ address, tls, protocol: 'h2', env, signal: limit });
      try {
        await speaksHttp2(socket, limit);
      } finally {
        socket.destroy();
      }
      return undefined;
    } catch (error) {
      return limit.aborted ? 'gRPC connection not ready: context deadline exceeded' : errorMessage(error);
    }
  };
  if ((await attempt({ isInsecure: true })) === undefined) {
    const problem = await attempt({ isInsecure: false });
    return { isTls: true, ...(problem !== undefined && { problem }) };
  }
  // It may be a server without TLS, or none at all.
  const problem = await attempt(undefined);
  if (problem !== undefined) throw failure(problem);
  return { isTls: false };
}

const TEST_TIMEOUT = 30_000;

/** Waits for the settings that every HTTP/2 server sends first. */
function speaksHttp2(socket: Socket, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const refused = (): void => {
      session.destroy();
      reject(failure('gRPC connection not ready: context deadline exceeded'));
    };
    const session = connectHttp2('http://localhost', { createConnection: () => socket });
    session.once('error', refused).once('close', refused);
    session.once('remoteSettings', () => {
      session.off('close', refused);
      session.destroy();
      resolve();
    });
    signal.addEventListener('abort', refused, { once: true });
  });
}

/** Opens a connection that is ready for HTTP. Throws `UNAVAILABLE`. */
export async function dial(options: DialOptions): Promise<Socket> {
  const { address, tls, protocol, env, signal } = options;
  const prefix = protocol === 'h2' ? 'error dial proxy: ' : '';
  let target: Endpoint;
  try {
    target = parseAddress(address);
  } catch (error) {
    throw failure(prefix + errorMessage(error), error);
  }
  let socket: Socket;
  try {
    socket = await openConnection(target, proxyFor(target, protocol, tls !== undefined, env), signal);
  } catch (error) {
    throw failure(prefix + dialText(target, error), error);
  }
  if (tls === undefined) return socket;
  try {
    return await secure(socket, target.host, tls, protocol, signal);
  } catch (error) {
    socket.destroy();
    throw failure(protocol === 'h2' ? `error creating connection: ${tlsText(error)}` : tlsText(error), error);
  }
}

/** For HTTP/2 the original only knows SOCKS proxies from `ALL_PROXY`. */
function proxyFor(
  target: Endpoint,
  protocol: DialOptions['protocol'],
  isSecure: boolean,
  env: Environment,
): URL | undefined {
  const host = target.host.includes(':') ? `[${target.host}]` : target.host;
  const url = new URL(`${isSecure ? 'https' : 'http'}://${host}:${target.port}`);
  if (protocol === 'http/1.1') return proxyFromEnvironment(url, { ...env });
  const proxy = env['ALL_PROXY'] || env['all_proxy'] || '';
  if (!/^socks5h?:\/\//i.test(proxy)) return undefined;
  const address = proxy.replace(/^socks5h/i, 'socks5');
  const settings = { NO_PROXY: env['NO_PROXY'] || env['no_proxy'] };
  return proxyFromEnvironment(url, { ...settings, HTTPS_PROXY: address, HTTP_PROXY: address });
}

const SYSTEM_ERRORS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connect: connection refused',
  ECONNRESET: 'connect: connection reset by peer',
  EHOSTUNREACH: 'connect: no route to host',
  ENETUNREACH: 'connect: network is unreachable',
  ETIMEDOUT: 'connect: connection timed out',
};

function dialText({ host, port }: Endpoint, error: unknown): string {
  // With several addresses there is one error for each.
  const first: unknown = error instanceof AggregateError ? error.errors[0] : error;
  if (!(first instanceof Error) || !('code' in first)) return errorMessage(error);
  if (first.code === 'ENOTFOUND' || first.code === 'EAI_AGAIN') {
    const [server = ''] = getServers();
    const where = server === '' ? '' : ` on ${isIP(server) === 6 ? `[${server}]` : server}:53`;
    return `dial tcp: lookup ${host}${where}: no such host`;
  }
  const text = SYSTEM_ERRORS[String(first.code)];
  if (text === undefined) return errorMessage(error);
  const address = 'address' in first ? String(first.address) : host;
  return `dial tcp ${isIP(address) === 6 ? `[${address}]` : address}:${port}: ${text}`;
}

let systemCertificates: string[] | undefined;

/** Go programs trust the certificates of the operating system, Node only its own list. */
function trusted(more: string | undefined): string[] {
  systemCertificates ??= [...new Set([...getCACertificates('system'), ...getCACertificates('default')])];
  return more === undefined ? systemCertificates : [...systemCertificates, more];
}

async function secure(
  plain: Socket,
  host: string,
  { isInsecure, ca, certificate }: TlsSettings,
  protocol: DialOptions['protocol'],
  signal: AbortSignal,
): Promise<Socket> {
  const servername = isIP(host) === 0 ? host : '';
  const socket = await startTls(
    plain,
    {
      host,
      servername,
      minVersion: 'TLSv1.2',
      ALPNProtocols: [protocol],
      ...(isInsecure ? {} : { ca: trusted(ca) }),
      ...certificate,
      // The result is checked below, before anything is sent. This way the error can say what is wrong.
      rejectUnauthorized: false,
    },
    signal,
  );
  if (!(socket instanceof TLSSocket)) throw failure('EOF');
  if (!isInsecure && !socket.authorized) {
    const problem = certificateProblem(host, socket.getPeerCertificate(), String(socket.authorizationError));
    throw failure(`tls: failed to verify certificate: x509: ${problem}`);
  }
  if (protocol === 'h2' && socket.alpnProtocol !== 'h2')
    throw failure(
      'credentials: cannot check peer: missing selected ALPN property. If you upgraded from a grpc-go version earlier than 1.67, your TLS connections may have stopped working due to ALPN enforcement. For more details, see: https://github.com/grpc/grpc-go/issues/434',
    );
  return socket;
}

/** What is wrong with a certificate, checked in the order of Go. */
function certificateProblem(host: string, certificate: PeerCertificate, reason: string): string {
  if (certificate.raw === undefined) return 'certificate is not valid';
  const now = new Date();
  const time = (date: Date): string => goTime(date, 'UTC').format(RFC3339);
  const current = (): string => goTime(now).format(RFC3339);
  const [from, to] = [new Date(certificate.valid_from), new Date(certificate.valid_to)];
  const expired = 'certificate has expired or is not yet valid: current time';
  if (now < from) return `${expired} ${current()} is before ${time(from)}`;
  if (now > to) return `${expired} ${current()} is after ${time(to)}`;
  return nameProblem(host, new X509Certificate(certificate.raw)) ?? authorityProblem(reason);
}

const authorityProblem = (reason: string): string =>
  /SIGNED|ISSUER|LEAF|VERIFY/.test(reason) ? 'certificate signed by unknown authority' : reason;

function nameProblem(host: string, certificate: X509Certificate): string | undefined {
  const names = [...(certificate.subjectAltName ?? '').matchAll(/(DNS|IP Address):([^,]+)/g)];
  const list = (kind: string): string[] =>
    names.filter(([, type]) => type === kind).map(([, , name = '']) => name);
  if (isIP(host) !== 0) {
    if (certificate.checkIP(host) !== undefined) return undefined;
    const addresses = list('IP Address');
    if (addresses.length === 0)
      return `cannot validate certificate for ${host} because it doesn't contain any IP SANs`;
    return `certificate is valid for ${addresses.join(', ')}, not ${host}`;
  }
  if (certificate.checkHost(host, { subject: 'never' }) !== undefined) return undefined;
  if (names.length === 0 && certificate.subject.includes('CN='))
    return 'certificate relies on legacy Common Name field, use SANs instead';
  const domains = list('DNS');
  if (domains.length === 0) return `certificate is not valid for any names, but wanted to match ${host}`;
  return `certificate is valid for ${domains.join(', ')}, not ${host}`;
}

function tlsText(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  if (/WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG|HTTP_REQUEST/.test(code))
    return 'tls: first record does not look like a TLS header';
  if (code === 'ECONNRESET') return 'EOF';
  if (/ERR_SSL_TLSV1_ALERT_/.test(code) || /ERR_SSL_SSLV3_ALERT_/.test(code))
    return `remote error: tls: ${code
      .replace(/^ERR_SSL_(TLSV1|SSLV3)_ALERT_/, '')
      .toLowerCase()
      .replaceAll('_', ' ')}`;
  return errorMessage(error);
}
