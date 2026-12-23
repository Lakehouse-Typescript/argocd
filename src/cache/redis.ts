/** A small client for Redis: what Argo CD needs, with TLS, Sentinel, pipelining and reconnection. */
import { createSecureContext, type SecureContext } from 'node:tls';
import { orAborted, retry, sleep, throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import {
  type ConnectionSettings,
  type Endpoint,
  isConnectionError,
  parseEndpoint,
  RedisConnection,
} from './connection.ts';
import type { PubSub } from './pub-sub.ts';
import { type CommandArgument, RedisReplyError, type Reply } from './resp.ts';
import { SentinelLocator } from './sentinel.ts';
import { closedError, Subscriber } from './subscriber.ts';

export { RedisReplyError } from './resp.ts';

/** Receives the measurements behind `argocd_redis_request_total` and `argocd_redis_request_duration`. */
export interface RedisMetrics {
  /** A command has ended, with all its attempts. A missing key is not a failure. */
  redisRequest(command: string, isFailed: boolean, milliseconds: number): void;
}

/** Name and password for a server. Without a password there is no login. */
export interface RedisCredentials {
  readonly username?: string;
  readonly password?: string;
}

/** TLS settings as PEM texts. */
export interface RedisTls {
  /** Certificates to trust instead of those that Node trusts. */
  readonly ca?: string | readonly string[];
  /** Certificate and key with which the client identifies itself. */
  readonly certificate?: string;
  readonly key?: string;
  /** Accepts any certificate of the server. */
  readonly isInsecure?: boolean;
}

/** Options of {@link RedisClient}. */
export interface RedisClientOptions extends RedisCredentials {
  /**
   * `host:port` or the path of a Unix socket; `localhost:6379` by default. A function is asked before every connection.
   * Not used with Sentinels.
   */
  readonly address?: string | (() => Promise<string>);
  /** Finds the server by asking Sentinels. */
  readonly sentinel?: RedisCredentials & {
    /** `host:port` of at least one Sentinel; it knows the others. */
    readonly addresses: readonly string[];
    readonly masterName: string;
  };
  readonly database?: number;
  /** For the server and the Sentinels; no TLS when it is missing. */
  readonly tls?: RedisTls | undefined;
  /** How often a command is tried again after a problem that may pass; 3 by default. */
  readonly maxRetries?: number;
  /** Longest silence of a server that owes an answer, 5 seconds by default. */
  readonly timeoutMs?: number;
  /** Largest reply in bytes. By default 512 MiB, the limit of Redis for a value. */
  readonly maxReplySize?: number;
  readonly metrics?: RedisMetrics | undefined;
  readonly logger?: Logger;
}

const MIN_BACKOFF_MS = 10;
const MAX_BACKOFF_MS = 1_000;
/** Attempts to connect for each attempt of a command. */
const CONNECT_ATTEMPTS = 5;
const CONNECT_PAUSE_MS = 100;
/** Pause between attempts to connect while the server is known to be gone. */
const PROBE_PAUSE_MS = 1_000;
const MASTER_CHANGED = 'the master has changed';
const SCAN_COUNT = 10_000;
/** Enough for a billion keys. */
const MAX_SCANS = 100_000;

/** Refusals that pass: the server is starting, was replaced as master, or is busy. */
const TRANSIENT = ['LOADING', 'READONLY', 'MASTERDOWN', 'CLUSTERDOWN', 'TRYAGAIN', 'NOREPLICAS'];

const isTransient = (error: unknown): boolean =>
  error instanceof RedisReplyError
    ? TRANSIENT.includes(error.kind) || error.message.startsWith('ERR max number of clients reached')
    : isConnectionError(error);

/**
 * A client for one Redis. All commands share a connection, which is made when the first one comes; commands that are
 * issued without waiting for each other travel together. After a problem they are tried again over a new connection.
 *
 * Once a command has failed in all its attempts because there is no connection, the others do not wait for theirs: they
 * fail at once until the server is back, which is looked at every second.
 */
export class RedisClient implements PubSub, AsyncDisposable {
  readonly #settings: ConnectionSettings;
  readonly #maxRetries: number;
  readonly #metrics: RedisMetrics | undefined;
  readonly #endpoint: () => Endpoint | Promise<Endpoint>;
  readonly #sentinels: SentinelLocator | undefined;
  readonly #subscriber: Subscriber;
  readonly #closed = new AbortController();
  #connection: RedisConnection | undefined;
  #connecting: Promise<RedisConnection> | undefined;
  /** The reason of the last failure to connect. */
  #connectError: unknown;
  /** Why there is no connection, while the server is known to be gone. */
  #outage: unknown;

  /** Throws CONFIG_INVALID for addresses and certificates that cannot be right. Does not connect yet. */
  constructor(options: RedisClientOptions = {}) {
    const { address = 'localhost:6379', sentinel, logger = silentLogger } = options;
    const shared = {
      tls: options.tls && {
        context: secureContext(options.tls),
        isInsecure: options.tls.isInsecure ?? false,
      },
      timeoutMs: options.timeoutMs ?? 5_000,
      maxReplySize: options.maxReplySize ?? 512 * 1024 * 1024,
    };
    const { username = '', password = '', database = 0 } = options;
    this.#settings = { ...shared, username, password, database };
    this.#maxRetries = options.maxRetries ?? 3;
    this.#metrics = options.metrics;
    if (typeof address === 'string') {
      const endpoint = parseEndpoint(address);
      this.#endpoint = () => endpoint;
    } else this.#endpoint = async () => parseEndpoint(await address());
    this.#sentinels =
      sentinel &&
      new SentinelLocator({
        endpoints: sentinel.addresses.map(parseEndpoint),
        masterName: sentinel.masterName,
        settings: {
          ...shared,
          username: sentinel.username ?? '',
          password: sentinel.password ?? '',
          database: 0,
        },
        onMaster: () => this.#leaveOldMaster(),
        logger,
      });
    this.#subscriber = new Subscriber({ open: (signal) => this.#open(signal), logger });
  }

  // Commands

  /** The value, or `undefined` when there is none. */
  async get(key: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    const reply = await this.#run(['GET', key], signal);
    if (reply === null) return undefined;
    if (Buffer.isBuffer(reply)) return reply;
    throw unexpected('GET');
  }

  /** Stores a value for a limited time. When that is not positive the key is deleted. */
  async set(key: string, value: string | Uint8Array, ttlMs: number, signal?: AbortSignal): Promise<void> {
    if (ttlMs <= 0) await this.delete(key, signal);
    else await this.#run(['SET', key, value, 'PX', wholeMs(ttlMs)], signal);
  }

  /** Stores a value unless there is one. Returns whether it was stored. */
  async setIfAbsent(
    key: string,
    value: string | Uint8Array,
    ttlMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (ttlMs <= 0) return false;
    return (await this.#run(['SET', key, value, 'PX', wholeMs(ttlMs), 'NX'], signal)) !== null;
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    await this.#run(['DEL', key], signal);
  }

  /** Moves a value, which keeps the rest of its lifetime. Returns false when there is none. */
  async rename(from: string, to: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.#run(['RENAME', from, to], signal);
      return true;
    } catch (error) {
      if (isMissingKey(error)) return false;
      throw error;
    }
  }

  /** All keys that start with a prefix. Keys that come or go meanwhile may be missing. */
  async keys(prefix: string, signal?: AbortSignal): Promise<string[]> {
    const keys = new Set<string>();
    const pattern = `${prefix.replace(/[*?[\]\\]/g, '\\$&')}*`;
    let cursor = '0';
    for (let scan = 0; scan < MAX_SCANS; scan++) {
      const command = ['SCAN', cursor, 'MATCH', pattern, 'COUNT', String(SCAN_COUNT)];
      const reply = await this.#run(command, signal);
      const [next, found] = Array.isArray(reply) ? reply : [];
      if (next === undefined || !Array.isArray(found)) throw unexpected('SCAN');
      for (const key of found) keys.add(String(key));
      cursor = String(next);
      if (cursor === '0') return [...keys];
    }
    throw unexpected('SCAN');
  }

  async publish(channel: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.#run(['PUBLISH', channel, message], signal);
  }

  subscribe(
    channel: string,
    onMessage: (message: string) => void,
    signal: AbortSignal,
    onSubscribed?: () => void,
  ): Promise<void> {
    return this.#subscriber.subscribe(channel, onMessage, signal, onSubscribed);
  }

  // Sending

  async #run(command: readonly CommandArgument[], signal: AbortSignal | undefined): Promise<Reply> {
    const start = performance.now();
    let isFailed = false;
    try {
      return await this.#attempt(command, signal);
    } catch (error) {
      isFailed = !isMissingKey(error);
      throw error;
    } finally {
      this.#metrics?.redisRequest(String(command[0]).toLowerCase(), isFailed, performance.now() - start);
    }
  }

  async #attempt(command: readonly CommandArgument[], signal: AbortSignal | undefined): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      if (this.#closed.signal.aborted) throw closedError();
      if (this.#outage !== undefined) throw this.#outage;
      try {
        return await this.#exchange(command, signal);
      } catch (error) {
        if (this.#closed.signal.aborted) throw closedError();
        if (!isTransient(error)) throw error;
        if (attempt >= this.#maxRetries) {
          const isGone = error === this.#connectError || isArgoError(error, 'TIMEOUT');
          if (isGone && !this.#connection?.isOpen) this.#waitForServer(error);
          throw error;
        }
      }
      await sleep(backoffMs(attempt), signal);
    }
  }

  async #exchange(command: readonly CommandArgument[], signal: AbortSignal | undefined): Promise<Reply> {
    const present = this.#connection;
    const connection = present?.isOpen ? present : await orAborted(this.#connect(), signal);
    try {
      return await orAborted(connection.send(command), signal);
    } catch (error) {
      // The address may lead to the new master by now.
      if (error instanceof RedisReplyError && error.kind === 'READONLY') connection.close(error);
      throw error;
    }
  }

  // Connecting

  /** One new connection for everybody who needs one now. */
  #connect(): Promise<RedisConnection> {
    this.#connecting ??= this.#keepConnection().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #keepConnection(): Promise<RedisConnection> {
    const { signal } = this.#closed;
    try {
      this.#connection = await retry(() => this.#open(signal), {
        attempts: CONNECT_ATTEMPTS,
        delayMs: CONNECT_PAUSE_MS,
        isRetryable: (error) => isConnectionError(error) && !signal.aborted,
        signal,
      });
      return this.#connection;
    } catch (error) {
      this.#connectError = error;
      throw error;
    }
  }

  /** Tries to connect until it succeeds. Meanwhile all commands fail. */
  #waitForServer(error: unknown): void {
    if (this.#outage !== undefined) return;
    this.#outage = error;
    const { signal } = this.#closed;
    const probe = async (): Promise<void> => {
      while (this.#outage !== undefined) {
        await sleep(PROBE_PAUSE_MS, signal);
        try {
          const connection = await this.#open(signal);
          await connection.send(['PING']).catch((error: unknown) => {
            // A server that refuses the command is there, too.
            if (!(error instanceof RedisReplyError)) throw error;
          });
          this.#connection = connection;
          this.#outage = undefined;
        } catch (cause) {
          this.#outage = cause;
        }
      }
    };
    // It only ends early when the client is closed.
    probe().catch(() => undefined);
  }

  async #open(signal: AbortSignal): Promise<RedisConnection> {
    const endpoint = (await this.#sentinels?.locate()) ?? (await this.#endpoint());
    const connection = await RedisConnection.open(endpoint, this.#settings, signal);
    if (this.#sentinels?.isMaster(endpoint) === false) {
      connection.close(MASTER_CHANGED);
      throw new ArgoError('UNAVAILABLE', MASTER_CHANGED);
    }
    return connection;
  }

  /** Leaves servers that are not the master anymore. */
  #leaveOldMaster(): void {
    for (const connection of [this.#connection, this.#subscriber.connection])
      if (connection && !this.#sentinels?.isMaster(connection.endpoint)) connection.close(MASTER_CHANGED);
  }

  /** Ends all connections. Commands that still wait for an answer fail. */
  async close(): Promise<void> {
    this.#closed.abort();
    this.#connection?.close();
    await Promise.all([this.#subscriber.close(), this.#sentinels?.close()]);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Redis has no other way to say that there is nothing to rename. */
const isMissingKey = (error: unknown): boolean =>
  error instanceof RedisReplyError && error.message === 'ERR no such key';

const unexpected = (command: string): ArgoError =>
  new ArgoError('UNAVAILABLE', `invalid reply from Redis to ${command}`);

const wholeMs = (milliseconds: number): string => String(Math.ceil(milliseconds));

/** A random pause that grows with the attempts, so that clients do not come back all at once. */
const backoffMs = (attempt: number): number =>
  Math.min(MIN_BACKOFF_MS + Math.random() * MIN_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);

function secureContext({ ca, certificate, key }: RedisTls): SecureContext {
  // Node would take an empty text for "not set" and trust all public authorities.
  if (typeof ca === 'string' && !ca.includes('-----BEGIN CERTIFICATE-----'))
    throw new ArgoError('CONFIG_INVALID', 'the CA certificates for Redis contain no certificate');
  try {
    return createSecureContext({
      ...(ca === undefined ? {} : { ca: typeof ca === 'string' ? ca : [...ca] }),
      ...(certificate === undefined ? {} : { cert: certificate }),
      ...(key === undefined ? {} : { key }),
      minVersion: 'TLSv1.2',
    });
  } catch (error) {
    const reason = errorMessage(error);
    throw new ArgoError('CONFIG_INVALID', `the certificates for Redis are not valid: ${reason}`);
  }
}
