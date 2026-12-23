/** Connections through HTTP, HTTPS and SOCKS5 proxies, and the proxy settings in environment variables. */
import { BlockList, connect as connectTcp, isIP, type Socket } from 'node:net';
import { type ConnectionOptions, connect as connectTls } from 'node:tls';
import { domainToASCII } from 'node:url';
import { ArgoError } from '../errors.ts';

/** Where a connection goes. */
export interface Endpoint {
  host: string;
  port: number;
}

/** Longest answer of a proxy that is read. */
const MAX_PROXY_ANSWER = 64 * 1024;

const fromEnv = (env: NodeJS.ProcessEnv, name: string): string => env[name.toLowerCase()] || env[name] || '';

/**
 * The proxy that `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` set for a URL, or `undefined`. Loopback addresses never
 * use one. The rules are those of Go programs, which differ from curl's in details.
 */
export function proxyFromEnvironment(target: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const text = fromEnv(env, target.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY');
  if (text === '') return undefined;
  const proxy = [text, `http://${text}`].find((url) => URL.canParse(url) && new URL(url).host !== '');
  const { host, port } = endpointOf(target);
  if (proxy === undefined || !mayUseProxy(host, port, fromEnv(env, 'NO_PROXY'))) return undefined;
  return new URL(proxy);
}

/** Host and port of a URL, without the brackets of IPv6 addresses. */
export function endpointOf(url: URL): Endpoint {
  const defaults: Record<string, number> = { 'http:': 80, 'https:': 443, 'socks5:': 1080 };
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port === '' ? (defaults[url.protocol] ?? 0) : Number(url.port),
  };
}

const ipFamily = (address: string): 'ipv4' | 'ipv6' => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

function mayUseProxy(host: string, port: number, noProxy: string): boolean {
  if (host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))) return false;
  return !noProxy.split(',').some((rule) => matchesRule(host, port, rule.trim().toLowerCase()));
}

/** URLs hold names with other letters in their ASCII form. */
const toAscii = (domain: string): string => domainToASCII(domain) || domain;

function matchesRule(host: string, port: number, rule: string): boolean {
  if (rule === '') return false;
  if (rule === '*') return true;
  const isAddress = isIP(host) !== 0;
  const [network = '', prefix] = rule.split('/');
  if (prefix !== undefined && isIP(network) !== 0) {
    if (!isAddress || !/^\d+$/.test(prefix) || Number(prefix) > (isIP(network) === 6 ? 128 : 32))
      return false;
    const block = new BlockList();
    block.addSubnet(network, Number(prefix), ipFamily(network));
    return block.check(host, ipFamily(host));
  }
  const withPort = /^(?:\[([^\]]*)\]|([^:]*)):(\d+)$/.exec(rule);
  const ruleHost = withPort ? (withPort[1] ?? withPort[2] ?? '') : rule;
  if (ruleHost === '' || (withPort && Number(withPort[3]) !== port)) return false;
  if (isAddress || isIP(ruleHost) !== 0) return host === ruleHost;
  const pattern = ruleHost.startsWith('*.') ? ruleHost.slice(1) : ruleHost;
  const domain = pattern.startsWith('.') ? `.${toAscii(pattern.slice(1))}` : toAscii(pattern);
  return domain.startsWith('.') ? host.endsWith(domain) : host === domain || host.endsWith(`.${domain}`);
}

/** Resolves when `event` fires; rejects when the socket fails or closes before. */
function ready(socket: Socket, event: 'connect' | 'secureConnect'): Promise<void> {
  return new Promise((resolve, reject) => {
    const onClose = (): void => reject(new ArgoError('UNAVAILABLE', 'EOF'));
    socket.once('error', reject).once('close', onClose);
    socket.once(event, () => {
      socket.off('error', reject).off('close', onClose);
      resolve();
    });
  });
}

/** Opens a TCP connection. Aborting the signal destroys the socket until the connection is there. */
async function dial({ host, port }: Endpoint, signal: AbortSignal): Promise<Socket> {
  const socket = connectTcp({
    host,
    port,
    autoSelectFamily: true,
    keepAlive: true,
    keepAliveInitialDelay: 30_000,
  });
  socket.setNoDelay(true);
  return abortable(socket, signal, () => ready(socket, 'connect'));
}

async function abortable(socket: Socket, signal: AbortSignal, work: () => Promise<void>): Promise<Socket> {
  const onAbort = (): void => {
    socket.destroy(signal.reason instanceof Error ? signal.reason : undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    await work();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Upgrades a connection to TLS and waits for the end of the handshake. */
export async function startTls(
  socket: Socket,
  options: ConnectionOptions,
  signal: AbortSignal,
): Promise<Socket> {
  const secure = connectTls({ ...options, socket });
  return abortable(secure, signal, () => ready(secure, 'secureConnect'));
}

/** Opens a TCP connection to `target`, through `proxy` when there is one. */
export async function openConnection(
  target: Endpoint,
  proxy: URL | undefined,
  signal: AbortSignal,
): Promise<Socket> {
  if (!proxy) return dial(target, signal);
  let socket = await dial(endpointOf(proxy), signal);
  if (proxy.protocol === 'https:') {
    const { host } = endpointOf(proxy);
    socket = await startTls(socket, { host, servername: isIP(host) === 0 ? host : '' }, signal);
  }
  const tunnel = proxy.protocol === 'socks5:' ? socksConnect : httpConnect;
  return abortable(socket, signal, () => tunnel(socket, target, proxy));
}

/** Reads until `size` says how many bytes the answer has, and puts back what follows it. */
function readAnswer(socket: Socket, size: (received: Buffer) => number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    // Not with `data` events: stopping those needs a pause, and the next reader would not know to end it.
    const finish = (error?: Error): void => {
      socket.off('readable', onReadable).off('error', finish).off('close', onClose);
      if (error) reject(error);
    };
    const onClose = (): void => finish(new ArgoError('UNAVAILABLE', 'EOF'));
    const onReadable = (): void => {
      const chunk: Buffer | null = socket.read();
      if (!chunk) return;
      received = Buffer.concat([received, chunk]);
      const length = size(received);
      if (length !== undefined && received.length >= length) {
        finish();
        if (received.length > length) socket.unshift(received.subarray(length));
        resolve(received.subarray(0, length));
      } else if (received.length > MAX_PROXY_ANSWER)
        finish(new ArgoError('UNAVAILABLE', 'the answer of the proxy is too long'));
    };
    socket.on('readable', onReadable).once('error', finish).once('close', onClose);
  });
}

/** The header that logs in at an HTTP proxy, if its URL has credentials. */
export function proxyAuthorization(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined;
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

async function httpConnect(socket: Socket, target: Endpoint, proxy: URL): Promise<void> {
  const address = `${isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`;
  const authorization = proxyAuthorization(proxy);
  const login = authorization === undefined ? '' : `Proxy-Authorization: ${authorization}\r\n`;
  socket.write(`CONNECT ${address} HTTP/1.1\r\nHost: ${address}\r\n${login}\r\n`);
  const answer = await readAnswer(socket, (received) => {
    const end = received.indexOf('\r\n\r\n');
    return end === -1 ? undefined : end + 4;
  });
  const [, status, text = ''] = /^HTTP\/1\.[01] (\d{3}) ?([^\r\n]*)/.exec(answer.toString('latin1')) ?? [];
  if (status !== '200') throw new ArgoError('UNAVAILABLE', text || `proxy answered with status ${status}`);
}

async function socksConnect(socket: Socket, target: Endpoint, proxy: URL): Promise<void> {
  const failed = (reason: string): ArgoError =>
    new ArgoError('UNAVAILABLE', `socks connect to ${target.host}:${target.port}: ${reason}`);
  const user = Buffer.from(decodeURIComponent(proxy.username));
  const password = Buffer.from(decodeURIComponent(proxy.password));
  if (user.length > 255 || password.length > 255 || target.host.length > 255) throw failed('name too long');

  socket.write(user.length > 0 ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
  const method = await readAnswer(socket, () => 2);
  if (method[0] !== 5 || (method[1] !== 0 && method[1] !== 2))
    throw failed('no acceptable authentication methods');
  if (method[1] === 2) {
    socket.write(
      Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]),
    );
    if ((await readAnswer(socket, () => 2))[1] !== 0) throw failed('username/password authentication failed');
  }

  // The proxy resolves the name, so that names only known in its network work.
  const name = Buffer.from(target.host);
  const port = Buffer.from([target.port >> 8, target.port & 255]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, port]));
  const answer = await readAnswer(socket, (received) => {
    const kind = received[3];
    if (kind === undefined || received.length < 5) return undefined;
    return 6 + (kind === 1 ? 4 : kind === 4 ? 16 : 1 + (received[4] ?? 0));
  });
  if (answer[1] !== 0) throw failed(SOCKS_ERRORS[answer[1] ?? 0] ?? `unknown code: ${answer[1]}`);
}

const SOCKS_ERRORS = [
  'succeeded',
  'general SOCKS server failure',
  'connection not allowed by ruleset',
  'network unreachable',
  'host unreachable',
  'connection refused',
  'TTL expired',
  'command not supported',
  'address type not supported',
];
