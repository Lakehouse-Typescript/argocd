/** The cache that the processes of an installation share, in the format of the original. */
import { constants } from 'node:buffer';
import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib';
import { ArgoError, errorMessage } from '../errors.ts';
import type { Cache } from './cache.ts';
import type { RedisClient } from './redis.ts';

/** How values are compressed; the names of compressed entries end in `.gz`. */
export type RedisCompression = 'gzip' | 'none';

/** Reads the name of a compression. Throws CONFIG_INVALID for an unknown one. */
export function parseCompression(name: string): RedisCompression {
  if (name === 'gzip' || name === 'none') return name;
  throw new ArgoError('CONFIG_INVALID', `unknown compression type: ${name}`);
}

/** Options of {@link RedisCache}. */
export interface RedisCacheOptions {
  /** Put before all names, for installations that share a Redis. */
  readonly keyPrefix?: string;
  /** `gzip` by default. All processes must use the same. */
  readonly compression?: RedisCompression;
}

/** Up to these sizes, handing a value to another thread keeps this one as busy as doing the work itself. */
const MAX_SYNC_GZIP = 16 * 1024;
const MAX_SYNC_GUNZIP = 4 * 1024;
/** Nobody stores so much; a small value that unpacks to more was made to do harm. */
const MAX_VALUE_SIZE = Math.min(512 * 1024 * 1024, constants.MAX_STRING_LENGTH);

const compress = promisify(gzip);
const decompress = promisify(gunzip) as (
  data: Uint8Array,
  options: { maxOutputLength: number },
) => Promise<Buffer>;

/** A {@link Cache} in Redis. Another Argo CD, also the original, can read its values and the other way round. */
export class RedisCache implements Cache {
  readonly #client: RedisClient;
  readonly #keyPrefix: string;
  readonly #isCompressed: boolean;

  constructor(client: RedisClient, { keyPrefix = '', compression = 'gzip' }: RedisCacheOptions = {}) {
    this.#client = client;
    this.#keyPrefix = keyPrefix;
    this.#isCompressed = compression === 'gzip';
  }

  #name(key: string): string {
    return `${this.#keyPrefix}${key}${this.#isCompressed ? '.gz' : ''}`;
  }

  async #encode(value: string): Promise<string | Uint8Array> {
    // Go's JSON encoder ends every value with a line break.
    const text = `${value}\n`;
    if (!this.#isCompressed) return text;
    return text.length <= MAX_SYNC_GZIP ? gzipSync(text) : compress(text);
  }

  async #decode(data: Buffer): Promise<string> {
    if (!this.#isCompressed) return withoutLineBreak(data);
    const options = { maxOutputLength: MAX_VALUE_SIZE };
    try {
      return withoutLineBreak(
        data.length <= MAX_SYNC_GUNZIP ? gunzipSync(data, options) : await decompress(data, options),
      );
    } catch (error) {
      throw new ArgoError('INTERNAL', `failed to decode cached data: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async get(key: string): Promise<string | undefined> {
    const data = await this.#client.get(this.#name(key));
    return data && (await this.#decode(data));
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.#client.set(this.#name(key), await this.#encode(value), ttlMs);
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<void> {
    await this.#client.setIfAbsent(this.#name(key), await this.#encode(value), ttlMs);
  }

  async delete(key: string): Promise<void> {
    await this.#client.delete(this.#name(key));
  }

  /** The value keeps the rest of its lifetime, as in the original. */
  async rename(from: string, to: string): Promise<boolean> {
    return this.#client.rename(this.#name(from), this.#name(to));
  }
}

const withoutLineBreak = (data: Buffer): string =>
  data.toString('utf8', 0, data.at(-1) === 0x0a ? data.length - 1 : data.length);
