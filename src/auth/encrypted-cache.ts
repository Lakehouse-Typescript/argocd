/** Tokens and answers of the provider that all replicas of the server share. Only they can read them. */
import { ArgoError, errorMessage } from '../errors.ts';
import { decrypt, encrypt } from './crypto.ts';

/** A key-value store, such as Redis. Values are JSON texts. */
export interface SharedCache {
  /** The value, or `undefined` when there is none or it has expired. */
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Encrypts what goes into a cache. */
export class EncryptedCache {
  readonly #cache: SharedCache;
  readonly #key: Uint8Array;

  constructor(cache: SharedCache, encryptionKey: Uint8Array) {
    this.#cache = cache;
    this.#key = encryptionKey;
  }

  /** The value, or `undefined` when there is none. Throws when somebody without the key has written it. */
  async get(key: string): Promise<string | undefined> {
    let stored: string | undefined;
    try {
      stored = await this.#cache.get(key);
    } catch (error) {
      throw failure('failed to get encrypted value from cache', error);
    }
    if (stored === undefined) return undefined;
    try {
      const text: unknown = JSON.parse(stored);
      return decrypt(Buffer.from(typeof text === 'string' ? text : '', 'base64'), this.#key).toString('utf8');
    } catch (error) {
      throw failure('failed to decrypt value from cache', error);
    }
  }

  /** Stores a value. One that would end at once is not stored. */
  async set(key: string, value: string, ttlMs: number): Promise<void> {
    if (!(ttlMs > 0)) return;
    await this.#cache.set(key, JSON.stringify(encrypt(value, this.#key).toString('base64')), ttlMs);
  }

  async delete(key: string): Promise<void> {
    await this.#cache.delete(key);
  }
}

const failure = (context: string, cause: unknown): ArgoError =>
  new ArgoError('UNAVAILABLE', `${context}: ${errorMessage(cause)}`, { cause });
