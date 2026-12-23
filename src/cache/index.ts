/** The cache of an installation: in Redis, where all its processes share it, or in memory. */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getCACertificates } from 'node:tls';
import { ArgoError, errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { StoredAppState } from './app-state.ts';
import { type Cache, MemoryCache, versionedCache } from './cache.ts';
import type { CacheOptions, RedisSettings, RedisTlsFiles } from './options.ts';
import { MemoryPubSub, type PubSub } from './pub-sub.ts';
import { RedisClient, type RedisClientOptions, type RedisMetrics, type RedisTls } from './redis.ts';
import { RedisCache } from './redis-cache.ts';
import { TwoLevelCache } from './two-level.ts';

export { StoredAppState, type StoredAppStateOptions } from './app-state.ts';
export { type Cache, MemoryCache, versionedCache } from './cache.ts';
export {
  type CacheOptions,
  cacheOptionsFromEnv,
  type RedisSettings,
  type RedisTlsFiles,
} from './options.ts';
export { MemoryPubSub, type PubSub } from './pub-sub.ts';
export {
  RedisClient,
  type RedisClientOptions,
  type RedisCredentials,
  type RedisMetrics,
  RedisReplyError,
  type RedisTls,
} from './redis.ts';
export { RedisCache, type RedisCacheOptions, type RedisCompression } from './redis-cache.ts';
export { TwoLevelCache, type TwoLevelCacheOptions } from './two-level.ts';

/** What {@link openCache} needs besides the settings. */
export interface OpenCacheContext {
  readonly logger?: Logger;
  readonly metrics?: RedisMetrics;
  /**
   * Keeps a copy of everything in memory and does not write what has not changed. For the controller, which writes the
   * state of all applications again and again.
   */
  readonly isTwoLevel?: boolean;
}

/** The parts of an open cache. All of them use the same connection. */
export interface OpenCache extends AsyncDisposable {
  /** Entries under exactly the given names, as single sign-on uses them. */
  readonly client: Cache;
  /** Entries whose names get the version of the cache: those of the repo server. */
  readonly items: Cache;
  /** State of applications, clusters and repositories. */
  readonly appState: StoredAppState;
  readonly pubSub: PubSub;
  /** For what is not a cache, such as revoked tokens. `undefined` without Redis. */
  readonly redis: RedisClient | undefined;
  close(): Promise<void>;
}

const HOUR_MS = 60 * 60_000;

/**
 * Reads the files with credentials and certificates and prepares the cache. Connects when the first value is needed,
 * so it does not matter whether Redis runs yet. Throws CONFIG_INVALID for wrong settings.
 */
export async function openCache(options: CacheOptions, context: OpenCacheContext = {}): Promise<OpenCache> {
  const { logger = silentLogger, metrics, isTwoLevel = false } = context;
  const redis =
    options.redis && new RedisClient({ ...(await clientOptions(options.redis)), logger, metrics });
  const store = redis ? new RedisCache(redis, options) : new MemoryCache();
  const client = isTwoLevel && redis ? new TwoLevelCache(store, { logger }) : store;
  const pubSub = redis ?? new MemoryPubSub();
  const defaultTtlMs = options.defaultTtlMs || HOUR_MS;
  const appState = new StoredAppState({
    cache: client,
    pubSub,
    appStateTtlMs: options.appStateTtlMs || defaultTtlMs,
    connectionStateTtlMs: options.connectionStateTtlMs || defaultTtlMs,
    treeShardSize: options.treeShardSize,
  });
  const close = async (): Promise<void> => redis?.close();
  return {
    client,
    items: versionedCache(client),
    appState,
    pubSub,
    redis,
    close,
    [Symbol.asyncDispose]: close,
  };
}

async function clientOptions(settings: RedisSettings): Promise<RedisClientOptions> {
  const { credentialsDirectory, address, database, sentinels, sentinelMaster, maxRetries, tls } = settings;
  const { server, sentinel } =
    credentialsDirectory === undefined
      ? { server: settings, sentinel: settings.sentinelCredentials }
      : await readCredentials(credentialsDirectory);
  const { username = '', password = '' } = server;
  return {
    username,
    password,
    database,
    maxRetries,
    ...(sentinels.length > 0
      ? { sentinel: { ...sentinel, addresses: sentinels, masterName: sentinelMaster } }
      : { address }),
    ...(tls && { tls: await readTls(tls) }),
  };
}

type Credentials = Pick<RedisClientOptions, 'username' | 'password'>;

/** Reads the credentials from the files of a mounted secret. Those that are not needed may be missing. */
async function readCredentials(directory: string): Promise<{ server: Credentials; sentinel: Credentials }> {
  await stat(directory).catch((error: unknown) => {
    const problem = `mount path "${directory}" does not exist or is inaccessible: ${errorMessage(error)}`;
    throw new ArgoError('CONFIG_INVALID', `failed to access Redis credentials: ${problem}`);
  });
  const read = async (name: string): Promise<string> => {
    const path = join(directory, name);
    try {
      return (await readFile(path, 'utf8')).trim();
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
      const problem = `failed to access Redis credential file ${path}: ${errorMessage(error)}`;
      throw new ArgoError('CONFIG_INVALID', problem);
    }
  };
  return {
    server: { username: await read('auth_username'), password: await read('auth') },
    sentinel: { username: await read('sentinel_username'), password: await read('sentinel_auth') },
  };
}

async function readTls(files: RedisTlsFiles): Promise<RedisTls> {
  const { caFile, certificateFile, keyFile, isInsecure = false } = files;
  const read = (path: string): Promise<string> =>
    readFile(path, 'utf8').catch((error: unknown) => {
      throw new ArgoError('CONFIG_INVALID', `cannot read the certificates for Redis: ${errorMessage(error)}`);
    });
  return {
    isInsecure,
    // Go trusts the certificates of the operating system, Node only its own list.
    ca: caFile ? await read(caFile) : [...getCACertificates('system'), ...getCACertificates('default')],
    ...(certificateFile && { certificate: await read(certificateFile), key: await read(keyFile ?? '') }),
  };
}
