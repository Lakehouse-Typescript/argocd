/** One connection to a Redis server or a Sentinel. */
import { createConnection, isIP, type Socket } from 'node:net';
import { connect as connectTls, type SecureContext } from 'node:tls';
import { throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { type CommandArgument, encodeCommand, RedisReplyError, type Reply, ReplyParser } from './resp.ts';

/** Where a server listens. */
export interface Endpoint {
  readonly host: string;
  readonly port: number;
  /** A Unix socket instead of host and port. */
  readonly path?: string;
}

/** How to talk to a server, whatever its address. */
export interface ConnectionSettings {
  readonly tls?: { readonly context: SecureContext; readonly isInsecure: boolean } | undefined;
  /** The default user when it is empty. */
  readonly username: string;
  /** Without a password there is no login. */
  readonly password: string;
  readonly database: number;
  /** Longest silence of a server that owes an answer. */
  readonly timeoutMs: number;
  /** Largest reply in bytes. */
  readonly maxReplySize: number;
}

interface Waiter {
  readonly resolve: (reply: Reply) => void;
  readonly reject: (error: ArgoError) => void;
  next?: Waiter;
}

/** Reads `host:port`, `[address]:port` or the path of a Unix socket. */
export function parseEndpoint(text: string): Endpoint {
  if (text.startsWith('/')) return { host: '', port: 0, path: text };
  const match = /^(?:\[([^\]]+)\]|([^:[\]]*)):(\d{1,5})$/.exec(text);
  const port = Number(match?.[3]);
  if (!match || port === 0 || port > 65_535)
    throw new ArgoError('CONFIG_INVALID', `the address of Redis must be host:port, but it is '${text}'`);
  return { host: match[1] ?? (match[2] || 'localhost'), port };
}

/** Writes an address the way {@link parseEndpoint} reads it. */
export const formatEndpoint = ({ host, port, path }: Endpoint): string =>
  path ?? (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

/** True for errors of the connection, not of a command: another connection may do better. */
export const isConnectionError = (error: unknown): boolean =>
  isArgoError(error, 'UNAVAILABLE', 'TIMEOUT') && !(error instanceof RedisReplyError);

/**
 * A connection. Commands go out at once and are answered in order. After any problem the connection is closed for good
 * and everybody who waits gets the error.
 */
export class RedisConnection {
  readonly endpoint: Endpoint;
  /** Settles when the connection has ended, with the reason. */
  readonly closed: Promise<ArgoError>;
  /** Receives the messages of the channels this connection has subscribed to. */
  onMessage: ((channel: string, message: string) => void) | undefined;
  readonly #socket: Socket;
  readonly #parser: ReplyParser;
  readonly #resolveClosed: (error: ArgoError) => void;
  #first: Waiter | undefined;
  #last: Waiter | undefined;
  #error: ArgoError | undefined;
  #receivedBytes = 0;
  #isCorked = false;

  private constructor(endpoint: Endpoint, socket: Socket, settings: ConnectionSettings) {
    this.endpoint = endpoint;
    let resolveClosed: (error: ArgoError) => void = () => {};
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    this.#resolveClosed = resolveClosed;
    this.#parser = new ReplyParser((reply) => this.#receive(reply), settings.maxReplySize);
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.setTimeout(settings.timeoutMs);
    socket.on('timeout', () => this.#onSilence(settings.timeoutMs));
    socket.on('error', (error) => this.#fail(`cannot use Redis at ${formatEndpoint(endpoint)}`, error));
    socket.on('close', () => this.#fail(`Redis at ${formatEndpoint(endpoint)} has closed the connection`));
    socket.on('data', (chunk: Buffer) => this.#read(chunk));
  }

  /** Connects and logs in. When the signal aborts the connection is closed, also later on. */
  static async open(
    endpoint: Endpoint,
    settings: ConnectionSettings,
    signal: AbortSignal,
  ): Promise<RedisConnection> {
    throwIfAborted(signal);
    const { socket, event } = openSocket(endpoint, settings);
    const connection = new RedisConnection(endpoint, socket, settings);
    const onAbort = (): void => connection.close();
    signal.addEventListener('abort', onAbort);
    void connection.closed.then(() => signal.removeEventListener('abort', onAbort));
    try {
      await connection.#expect(() => socket.once(event, () => connection.#answer(null)));
      await connection.#login(settings);
      if (settings.database > 0) await connection.send(['SELECT', String(settings.database)]);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async #login({ username, password }: ConnectionSettings): Promise<void> {
    if (password === '') return;
    try {
      // Unlike AUTH this also works when the server has no password.
      await this.send(['HELLO', '2', 'AUTH', username || 'default', password]);
      return;
    } catch (error) {
      if (!(error instanceof RedisReplyError)) throw error;
    }
    try {
      // Servers before Redis 6 only know this.
      await this.send(['AUTH', ...(username === '' ? [] : [username]), password]);
    } catch (error) {
      if (!(error instanceof RedisReplyError)) throw error;
      const reason = error.message.replaceAll(password, '***');
      throw new ArgoError('CONFIG_INVALID', `failed to authenticate: ${reason}`);
    }
  }

  /** False after {@link close} and after any problem. */
  get isOpen(): boolean {
    return this.#error === undefined;
  }

  /** Sends a command. Rejects with a {@link RedisReplyError} when Redis refuses it. */
  send(command: readonly CommandArgument[]): Promise<Reply> {
    return this.#expect(() => this.#write(encodeCommand(command)));
  }

  /** Waits for the next answer after `start` has caused it. */
  #expect(start: () => void): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.#error) {
        reject(this.#error);
        return;
      }
      const waiter: Waiter = { resolve, reject };
      if (this.#last) this.#last.next = waiter;
      else this.#first = waiter;
      this.#last = waiter;
      start();
    });
  }

  #write(parts: readonly CommandArgument[]): void {
    // All commands of the same moment leave together.
    if (!this.#isCorked) {
      this.#isCorked = true;
      this.#socket.cork();
      process.nextTick(() => {
        this.#isCorked = false;
        this.#socket.uncork();
      });
    }
    for (const part of parts) this.#socket.write(part);
  }

  #read(chunk: Buffer): void {
    this.#receivedBytes += chunk.length;
    if (this.#error) return;
    try {
      this.#parser.push(chunk);
    } catch (error) {
      this.#fail(`cannot use Redis at ${formatEndpoint(this.endpoint)}`, error);
    }
  }

  #receive(reply: Reply): void {
    if (this.#error) return;
    if (this.onMessage && Array.isArray(reply) && String(reply[0]) === 'message') {
      this.onMessage(String(reply[1]), String(reply[2]));
    } else if (this.#first) {
      this.#answer(reply);
    } else {
      throw new ArgoError('UNAVAILABLE', 'invalid reply from Redis: nobody asked for it');
    }
  }

  /** Gives an answer to whoever has waited longest. */
  #answer(reply: Reply): void {
    const waiter = this.#first;
    this.#first = waiter?.next;
    if (!this.#first) this.#last = undefined;
    if (reply instanceof RedisReplyError) waiter?.reject(reply);
    else waiter?.resolve(reply);
  }

  #onSilence(timeoutMs: number): void {
    if (!this.#first) return;
    // When this process was busy for long, the answer may have arrived meanwhile without being read.
    const receivedBytes = this.#receivedBytes;
    setImmediate(() => {
      if (this.#first && receivedBytes === this.#receivedBytes)
        this.#end(
          new ArgoError(
            'TIMEOUT',
            `Redis at ${formatEndpoint(this.endpoint)} did not answer within ${timeoutMs} ms`,
          ),
        );
    });
  }

  #fail(context: string, cause?: unknown): void {
    const detail = cause === undefined ? '' : `: ${errorMessage(cause)}`;
    this.#end(new ArgoError('UNAVAILABLE', context + detail, { cause }));
  }

  #end(error: ArgoError): void {
    if (this.#error) return;
    this.#error = error;
    this.#socket.destroy();
    for (let waiter = this.#first; waiter; waiter = waiter.next) waiter.reject(error);
    this.#first = undefined;
    this.#last = undefined;
    this.#resolveClosed(error);
  }

  /** Ends the connection. Whoever still waits for an answer gets an error. */
  close(reason?: unknown): void {
    this.#fail(`the connection to Redis at ${formatEndpoint(this.endpoint)} was closed`, reason);
  }
}

/** Starts to connect. `event` tells when the connection, with TLS if asked for, is there. */
function openSocket(
  { host, port, path }: Endpoint,
  { tls }: ConnectionSettings,
): { socket: Socket; event: string } {
  const target = path === undefined ? { host, port } : { path };
  if (!tls) return { socket: createConnection(target), event: 'connect' };
  const socket = connectTls({
    ...target,
    secureContext: tls.context,
    rejectUnauthorized: !tls.isInsecure,
    ...(isIP(host) === 0 && path === undefined ? { servername: host } : {}),
  });
  return { socket, event: 'secureConnect' };
}
