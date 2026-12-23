/** Keeps what expires, such as tokens and temporary keys, and shares requests for the same thing. */
import { orAborted } from '../async.ts';
import { isArgoError } from '../errors.ts';

/** Something with the time at which it expires, in milliseconds since 1970. Without a time it never does. */
export interface Expiring {
  readonly expiresAt?: number | undefined;
}

interface Entry<T> {
  value: Promise<T>;
  /** Set once the value has arrived. */
  expiresAt: number;
}

/** A cache for things that expire. Requests for the same key share one call. */
export class ExpiringCache<T extends Expiring> {
  readonly #entries = new Map<string, Entry<T>>();

  /** Returns the cached value, or fetches it when it is missing or expires within `marginMs`. */
  async get(
    key: string,
    marginMs: number,
    signal: AbortSignal | undefined,
    fetch: () => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const existing = this.#entries.get(key);
      const isOwn = !existing || existing.expiresAt - marginMs <= Date.now();
      const entry = isOwn ? { value: fetch(), expiresAt: Number.POSITIVE_INFINITY } : existing;
      if (isOwn) this.#entries.set(key, entry);
      try {
        const value = await orAborted(entry.value, signal);
        entry.expiresAt = value.expiresAt ?? Number.POSITIVE_INFINITY;
        this.#evict();
        return value;
      } catch (error) {
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
        // The shared call was aborted by the caller that started it, not by this one.
        if (isOwn || signal?.aborted || !isArgoError(error, 'ABORTED')) throw error;
      }
    }
  }

  #evict(): void {
    const now = Date.now();
    for (const [key, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(key);
  }
}
