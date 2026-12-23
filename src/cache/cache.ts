/** Where Argo CD keeps results that it can compute again: in memory, or in a store that several processes share. */
import { ArgoError } from '../errors.ts';

/** A key-value store. Values are JSON texts. A value whose lifetime is not positive counts as expired at once. */
export interface Cache {
  /** The value, or `undefined` when there is none or it has expired. */
  get(key: string): Promise<string | undefined>;
  /** Stores a value for a limited time. */
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** Stores a value unless the key has one already. This must be atomic: it is used for locks. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Moves a value to another key, where it lives no longer than it would have before. `ttlMs` is the longest lifetime
   * of such values. Returns false when there is no value.
   */
  rename(from: string, to: string, ttlMs: number): Promise<boolean>;
}

/** A value in a {@link MemoryCache}. */
export interface MemoryEntry {
  readonly value: string;
  /** Milliseconds since 1970. */
  readonly expiresAt: number;
}

const SWEEP_INTERVAL_MS = 60_000;

/** A {@link Cache} in the memory of this process. The values used least recently make room for new ones. */
export class MemoryCache implements Cache {
  readonly #entries = new Map<string, MemoryEntry>();
  readonly #maxSize: number;
  #size = 0;
  #sweptAt = Date.now();

  /** @param maxSize Total length of all keys and values; about 256 million characters by default. */
  constructor(maxSize = 2 ** 28) {
    if (maxSize <= 0) throw new ArgoError('INVALID_ARGUMENT', 'the size of the cache must be positive');
    this.#maxSize = maxSize;
  }

  /** Like {@link get}, but at once and with the end of the lifetime. */
  peek(key: string): MemoryEntry | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#remove(key);
    if (entry.expiresAt <= Date.now()) return undefined;
    this.#add(key, entry);
    return entry;
  }

  async get(key: string): Promise<string | undefined> {
    return this.peek(key)?.value;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.#store(key, { value, expiresAt: Date.now() + ttlMs });
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<void> {
    if (!this.peek(key)) await this.set(key, value, ttlMs);
  }

  async delete(key: string): Promise<void> {
    this.#remove(key);
  }

  async rename(from: string, to: string, ttlMs: number): Promise<boolean> {
    const entry = this.peek(from);
    if (!entry) return false;
    this.#remove(from);
    this.#store(to, { value: entry.value, expiresAt: Math.min(entry.expiresAt, Date.now() + ttlMs) });
    return true;
  }

  /** Removes all values. */
  clear(): void {
    this.#entries.clear();
    this.#size = 0;
  }

  #store(key: string, entry: MemoryEntry): void {
    this.#remove(key);
    const now = Date.now();
    if (now - this.#sweptAt >= SWEEP_INTERVAL_MS) this.#sweep(now);
    if (entry.expiresAt <= now) return;
    this.#add(key, entry);
    for (const oldest of this.#entries.keys()) {
      if (this.#size <= this.#maxSize) break;
      this.#remove(oldest);
    }
  }

  /** Nobody asks for the values of an application that is gone, so they would stay for long. */
  #sweep(now: number): void {
    this.#sweptAt = now;
    for (const [key, { expiresAt }] of this.#entries) if (expiresAt <= now) this.#remove(key);
  }

  #add(key: string, entry: MemoryEntry): void {
    this.#entries.set(key, entry);
    this.#size += key.length + entry.value.length;
  }

  #remove(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#size -= key.length + entry.value.length;
  }
}

/** Version of the format of the values: the same as in the original, since both may share a store. */
const CACHE_VERSION = '1.8.3';

/** The full name of a cache entry, and of the channel that tells about its changes. */
export const versionedKey = (key: string): string => `${key}|${CACHE_VERSION}`;

/** A view of a cache in which every key gets the version of the values. */
export function versionedCache(cache: Cache): Cache {
  return {
    get: (key) => cache.get(versionedKey(key)),
    set: (key, value, ttlMs) => cache.set(versionedKey(key), value, ttlMs),
    setIfAbsent: (key, value, ttlMs) => cache.setIfAbsent(versionedKey(key), value, ttlMs),
    delete: (key) => cache.delete(versionedKey(key)),
    rename: (from, to, ttlMs) => cache.rename(versionedKey(from), versionedKey(to), ttlMs),
  };
}
