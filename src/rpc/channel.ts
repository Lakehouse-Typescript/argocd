/** What the two ways to reach a server, gRPC and gRPC-Web, have in common. */
import { connect as connectSocket, isIP, type Socket } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { type Endpoint, openConnection, proxyFromEnvironment, startTls } from '../cluster/proxy.ts';
import { errorMessage } from '../errors.ts';
import type { Metadata } from './metadata.ts';
import { decodeDetails, RpcError, Status, type StatusDetail, unescapeMessage } from './status.ts';

/** One call as bytes. */
export interface ChannelCall {
  /** Full gRPC path. */
  readonly path: string;
  readonly messages: AsyncIterable<Uint8Array>;
  readonly headers: Readonly<Record<string, readonly string[]>>;
  /** Aborted with the {@link RpcError} that the call then ends with. */
  readonly signal: AbortSignal;
  readonly onHeader: (metadata: Metadata) => void;
  readonly onTrailer: (metadata: Metadata) => void;
}

/** A way to reach a server. */
export interface Channel {
  /** Makes a call and yields the responses. Throws an {@link RpcError} when the call fails. */
  call(call: ChannelCall): AsyncIterable<Buffer>;
  /** Ends all calls and closes the connections. */
  close(): Promise<void>;
}

/** How to connect with a server. */
export interface ConnectOptions {
  /** Where the server is; also the name that its certificate must have. */
  target: Endpoint | { path: string };
  /** Options of TLS, such as `ca`, `cert`, `key` and `rejectUnauthorized`. Undefined for plain connections. */
  tls: ConnectionOptions | undefined;
  /** Opens the connection in another way, e.g. through a port forward. TLS is added to it. */
  connect: ((signal: AbortSignal) => Promise<Socket>) | undefined;
}

/** Opens a connection to a server, through the proxy that the environment sets. */
export async function connectTo(
  { target, tls, connect }: ConnectOptions,
  protocol: 'h2' | 'http/1.1',
  signal: AbortSignal,
): Promise<Socket> {
  try {
    const socket = await (connect ? connect(signal) : dial(target, signal));
    if (tls === undefined) return socket;
    const host = 'host' in target ? target.host : '';
    // Addresses are checked too, but must not be sent as a name.
    const names = { host, servername: isIP(host) === 0 ? host : '' };
    return await startTls(socket, { ...names, ...tls, ALPNProtocols: [protocol] }, signal);
  } catch (error) {
    if (signal.aborted && signal.reason instanceof RpcError) throw signal.reason;
    const reason = `connection error: desc = "transport: Error while dialing: ${errorMessage(error)}"`;
    throw new RpcError(Status.Unavailable, reason, { cause: error });
  }
}

function dial(target: ConnectOptions['target'], signal: AbortSignal): Promise<Socket> {
  if ('path' in target) return dialUnix(target.path, signal);
  const url = new URL(
    `https://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`,
  );
  return openConnection(target, proxyFromEnvironment(url), signal);
}

function dialUnix(path: string, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket({ path });
    const onAbort = (): void => {
      socket.destroy();
      reject(signal.reason);
    };
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', reject);
    socket.once('connect', () => {
      signal.removeEventListener('abort', onAbort);
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

/** The header with the time that is left, in the unit that Go would choose. */
export function timeoutHeader(milliseconds: number): string {
  if (milliseconds <= 0) return '0n';
  const units: [unit: string, size: number][] = [
    ['n', 1e-6],
    ['u', 1e-3],
    ['m', 1],
    ['S', 1000],
    ['M', 60_000],
  ];
  // At most eight digits are allowed.
  for (const [unit, size] of units) {
    const value = Math.ceil(milliseconds / size);
    if (value < 1e8) return `${value}${unit}`;
  }
  return `${Math.ceil(milliseconds / 3_600_000)}H`;
}

/** Throws unless the status in the headers is OK. */
export function checkStatus(headers: Metadata): void {
  const text = headers.get('grpc-status') ?? '';
  if (text === '0') return;
  if (!/^\d{1,9}$/.test(text)) {
    const problem = `strconv.ParseInt: parsing ${JSON.stringify(text)}: invalid syntax`;
    throw new RpcError(Status.Unknown, `transport: malformed grpc-status: ${problem}`);
  }
  const details = detailsOf(headers.get('grpc-status-details-bin'));
  throw new RpcError(Number(text), unescapeMessage(headers.get('grpc-message') ?? ''), { details });
}

function detailsOf(header: string | undefined): StatusDetail[] {
  if (header === undefined) return [];
  try {
    return decodeDetails(header);
  } catch {
    // The status itself matters more than broken details.
    return [];
  }
}

const HTTP_CODES: Readonly<Record<number, number>> = {
  400: Status.Internal,
  401: Status.Unauthenticated,
  403: Status.PermissionDenied,
  404: Status.Unimplemented,
  429: Status.Unavailable,
  502: Status.Unavailable,
  503: Status.Unavailable,
  504: Status.Unavailable,
};

/** The gRPC status for an HTTP status of a server that does not speak gRPC. */
export const codeOfHttpStatus = (status: number): number => HTTP_CODES[status] ?? Status.Unknown;
