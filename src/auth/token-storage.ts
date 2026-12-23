/** Tokens that are no longer good although their time is not over, shared by all replicas of the server. */
import { sleep } from '../async.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Remembers revoked tokens. */
export interface TokenStorage {
  /** Answers from memory, as it is asked for every request. */
  isRevoked(id: string): boolean;
  /** @param ttlMs Time until the token ends by itself, after which it may be forgotten. */
  revoke(id: string, ttlMs: number, signal?: AbortSignal): Promise<void>;
}

/** The operations of Redis that are needed to share revoked tokens. */
export interface RevocationStore {
  set(key: string, value: string, ttlMs: number, signal?: AbortSignal): Promise<void>;
  publish(channel: string, message: string, signal?: AbortSignal): Promise<void>;
  /** All keys with a prefix, found with SCAN. */
  keys(prefix: string, signal: AbortSignal): Promise<string[]>;
  /** Calls back for each message until the signal aborts, also after it had to connect again. */
  subscribe(channel: string, onMessage: (message: string) => void, signal: AbortSignal): Promise<void>;
}

const KEY_PREFIX = 'revoked-token|';
const CHANNEL = 'new-revoked-token';
const SYNC_INTERVAL_MS = 15_000;
const RETRY_DELAY_MS = 60_000;

/** Revoked tokens of one process, for tests and servers without Redis. */
export class MemoryTokenStorage implements TokenStorage {
  readonly #ends = new Map<string, number>();

  isRevoked(id: string): boolean {
    return (this.#ends.get(id) ?? 0) > Date.now();
  }

  async revoke(id: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    for (const [other, end] of this.#ends) if (end <= now) this.#ends.delete(other);
    this.#ends.set(id, now + ttlMs);
  }
}

/** Options of {@link SharedTokenStorage}. */
export interface SharedTokenStorageOptions {
  readonly logger?: Logger;
  readonly syncIntervalMs?: number;
  readonly retryDelayMs?: number;
}

/** Keeps revoked tokens in Redis, with the keys of the original, and a copy of them in memory. */
export class SharedTokenStorage implements TokenStorage {
  readonly #store: RevocationStore;
  readonly #logger: Logger;
  readonly #syncIntervalMs: number;
  readonly #retryDelayMs: number;
  readonly #closed = new AbortController();
  #revoked = new Set<string>();
  /** Those that a running scan may have missed. */
  #recent = new Set<string>();
  #running: Promise<unknown> | undefined;

  constructor(store: RevocationStore, options: SharedTokenStorageOptions = {}) {
    this.#store = store;
    this.#logger = options.logger ?? silentLogger;
    this.#syncIntervalMs = options.syncIntervalMs ?? SYNC_INTERVAL_MS;
    this.#retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  }

  /** Loads the revoked tokens and follows changes until {@link close}. The promise settles after the first load. */
  async start(): Promise<void> {
    if (this.#running) return;
    const { signal } = this.#closed;
    const isLoaded = await this.#load(signal);
    this.#running = Promise.all([this.#follow(signal), this.#repeat(isLoaded, signal)]);
  }

  async #load(signal: AbortSignal): Promise<boolean> {
    const seen = this.#recent;
    this.#recent = new Set();
    try {
      const keys = await this.#store.keys(KEY_PREFIX, signal);
      this.#revoked = new Set([...keys.map((key) => key.slice(KEY_PREFIX.length)), ...seen, ...this.#recent]);
      return true;
    } catch (error) {
      for (const id of seen) this.#recent.add(id);
      if (!signal.aborted)
        this.#logger.warn(
          `Failed to resync revoked tokens. retrying again in ${this.#retryDelayMs / 1000} seconds: ${errorMessage(error)}`,
        );
      return false;
    }
  }

  async #repeat(isLoaded: boolean, signal: AbortSignal): Promise<void> {
    let wasLoaded = isLoaded;
    while (!signal.aborted) {
      await sleep(wasLoaded ? this.#syncIntervalMs : this.#retryDelayMs, signal).catch(() => undefined);
      if (!signal.aborted) wasLoaded = await this.#load(signal);
    }
  }

  async #follow(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.#store.subscribe(CHANNEL, (id) => this.#remember(id), signal);
      } catch (error) {
        if (!signal.aborted) this.#logger.warn(`Failed to follow revoked tokens: ${errorMessage(error)}`);
      }
      // The regular sync covers the gap.
      await sleep(this.#syncIntervalMs, signal).catch(() => undefined);
    }
  }

  #remember(id: string): void {
    this.#revoked.add(id);
    this.#recent.add(id);
  }

  isRevoked(id: string): boolean {
    return this.#revoked.has(id);
  }

  async revoke(id: string, ttlMs: number, signal?: AbortSignal): Promise<void> {
    this.#remember(id);
    await this.#store.set(KEY_PREFIX + id, '', ttlMs, signal);
    await this.#store.publish(CHANNEL, id, signal);
  }

  /** Stops following changes. */
  async close(): Promise<void> {
    this.#closed.abort();
    await this.#running;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
