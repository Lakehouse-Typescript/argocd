/** A cache in front of a shared one that saves writes: what the controller stores is mostly what is there already. */
import { randomUUID } from 'node:crypto';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type Cache, MemoryCache } from './cache.ts';

/** Options of {@link TwoLevelCache}. */
export interface TwoLevelCacheOptions {
  /** How long values that were read from the store are answered from memory; 10 minutes by default. */
  readonly memoryTtlMs?: number;
  /** How often to look whether the store has lost its data; 30 seconds by default. */
  readonly checkIntervalMs?: number;
  readonly logger?: Logger;
}

const MARKER_TTL_MS = 24 * 60 * 60_000;

/**
 * Keeps a copy of all values in memory. An unchanged value is not written again while less than half of its lifetime
 * is over. A marker in the store tells when the store has lost its data, for example because Redis was restarted.
 */
export class TwoLevelCache implements Cache {
  readonly #store: Cache;
  readonly #memoryTtlMs: number;
  readonly #checkIntervalMs: number;
  readonly #logger: Logger;
  /** What this process has written last. */
  readonly #written = new MemoryCache();
  /** What it has only read, so nobody knows for how long the store will have it. */
  readonly #read = new MemoryCache();
  /** Counts changes, so that a value that was read before a change is not kept after it. */
  #changes = 0;

  readonly #markerKey = `twolevelclient|marker|${randomUUID()}`;
  #markerSaved: Promise<void> | undefined;
  /** 0 until the marker was stored. */
  #markerSavedAt = 0;
  #checkedAt = 0;
  #checking: Promise<boolean> | undefined;

  constructor(store: Cache, options: TwoLevelCacheOptions = {}) {
    this.#store = store;
    this.#memoryTtlMs = options.memoryTtlMs ?? 10 * 60_000;
    this.#checkIntervalMs = options.checkIntervalMs ?? 30_000;
    this.#logger = options.logger ?? silentLogger;
  }

  async get(key: string): Promise<string | undefined> {
    const local = this.getLocal(key);
    if (local !== undefined) return local;
    const changes = this.#changes;
    const value = await this.#store.get(key);
    if (value !== undefined && changes === this.#changes) await this.#read.set(key, value, this.#memoryTtlMs);
    return value;
  }

  /** The value if there is a copy in memory. Does not ask the store. */
  getLocal(key: string): string | undefined {
    return (this.#written.peek(key) ?? this.#read.peek(key))?.value;
  }

  /** Forgets the copy, so that the next value is written in any case: another process may have changed the store. */
  invalidateLocal(key: string): void {
    this.#changes++;
    void this.#written.delete(key);
    void this.#read.delete(key);
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.#markerSaved ??= this.#saveMarker();
    await this.#markerSaved;
    if (this.#isFresh(key, value, ttlMs) && !(await this.#isStoreReset())) return;
    await this.#change([key], this.#store.set(key, value, ttlMs));
    await this.#written.set(key, value, ttlMs);
  }

  /** Waits for a change of the store. Afterwards the copies are outdated; if it failed, nobody knows. */
  async #change<T>(keys: readonly string[], change: Promise<T>): Promise<T> {
    try {
      return await change;
    } finally {
      for (const key of keys) this.invalidateLocal(key);
    }
  }

  #isFresh(key: string, value: string, ttlMs: number): boolean {
    const entry = this.#written.peek(key);
    return entry?.value === value && entry.expiresAt - Date.now() > ttlMs / 2;
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<void> {
    await this.#change([key], this.#store.setIfAbsent(key, value, ttlMs));
  }

  async delete(key: string): Promise<void> {
    await this.#change([key], this.#store.delete(key));
  }

  async rename(from: string, to: string, ttlMs: number): Promise<boolean> {
    return this.#change([from, to], this.#store.rename(from, to, ttlMs));
  }

  // The marker

  /** True when the store has lost its data. Then the copies are forgotten too. */
  async #isStoreReset(): Promise<boolean> {
    if (this.#checking) return this.#checking;
    if (Date.now() - this.#checkedAt < this.#checkIntervalMs) return false;
    this.#checking = this.#check();
    try {
      return await this.#checking;
    } finally {
      this.#checking = undefined;
      this.#checkedAt = Date.now();
    }
  }

  async #check(): Promise<boolean> {
    try {
      if ((await this.#store.get(this.#markerKey)) !== undefined) return false;
    } catch (error) {
      // A store that does not answer may still have its data.
      this.#logger.warn(
        `Failed to check marker key '${this.#markerKey}' in external cache: ${errorMessage(error)}`,
      );
      return false;
    }
    const isLost = this.#markerSavedAt > 0 && Date.now() - this.#markerSavedAt < MARKER_TTL_MS;
    if (isLost)
      this.#logger.info(
        `Marker key '${this.#markerKey}' is missing from external cache, flushing in-memory cache`,
      );
    this.#written.clear();
    this.#read.clear();
    await this.#saveMarker();
    return true;
  }

  async #saveMarker(): Promise<void> {
    const savedAt = Date.now();
    try {
      await this.#store.set(this.#markerKey, JSON.stringify(this.#markerKey), MARKER_TTL_MS);
      this.#markerSavedAt = savedAt;
    } catch (error) {
      this.#logger.warn(
        `Failed to save marker key '${this.#markerKey}' in external cache: ${errorMessage(error)}`,
      );
    }
  }
}
