/** Settings of the cache from the environment variables of the original. */
import { type Environment, EnvironmentReader } from '../env.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { RedisCredentials } from './redis.ts';
import { parseCompression, type RedisCompression } from './redis-cache.ts';

/** Paths of the files for TLS connections to Redis. */
export interface RedisTlsFiles {
  /** Without it the certificates of the operating system are trusted. */
  readonly caFile?: string | undefined;
  readonly certificateFile?: string | undefined;
  readonly keyFile?: string | undefined;
  readonly isInsecure?: boolean;
}

/** Where Redis is and how to log in. */
export interface RedisSettings extends RedisCredentials {
  readonly address: string;
  readonly database: number;
  /** `host:port` of Sentinels. When there are any, they are asked for the server and `address` is not used. */
  readonly sentinels: readonly string[];
  readonly sentinelMaster: string;
  readonly sentinelCredentials: RedisCredentials;
  /** Directory with the files `auth`, `auth_username`, `sentinel_auth` and `sentinel_username`, used instead. */
  readonly credentialsDirectory?: string | undefined;
  /** No TLS when it is missing. */
  readonly tls?: RedisTlsFiles | undefined;
  readonly maxRetries: number;
}

/** Settings of all that is kept in the cache. */
export interface CacheOptions {
  /** Without Redis everything stays in the memory of this process. */
  readonly redis?: RedisSettings | undefined;
  readonly keyPrefix: string;
  readonly compression: RedisCompression;
  /** Lifetime of values whose own is 0. */
  readonly defaultTtlMs: number;
  readonly appStateTtlMs: number;
  readonly connectionStateTtlMs: number;
  /** Nodes in each part of a resource tree; 0 stores trees in one piece. */
  readonly treeShardSize: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Reads the settings, with the defaults of the original. Flags may replace them afterwards; TLS only has flags. Throws
 * CONFIG_INVALID for an unknown compression.
 *
 * @param prefix For a second set of settings, such as `REPO_SERVER_`. As in the original only names and passwords can
 * differ there; variables like `REPO_SERVER_REDIS_SERVER` have no effect.
 */
export function cacheOptionsFromEnv(
  env: Environment = process.env,
  logger: Logger = silentLogger,
  prefix = '',
): CacheOptions {
  const read = new EnvironmentReader(env, logger);
  const secret = (name: string): string => read.text(prefix + name) || read.text(name);
  return {
    redis: {
      address: read.text('REDIS_SERVER', 'argocd-redis:6379'),
      database: read.integer('REDISDB', 0),
      sentinels: read.list('REDIS_SENTINEL_HOSTS'),
      sentinelMaster: read.text('REDIS_SENTINEL_MASTER', 'master'),
      username: secret('REDIS_USERNAME'),
      password: secret('REDIS_PASSWORD'),
      sentinelCredentials: {
        username: secret('REDIS_SENTINEL_USERNAME'),
        password: secret('REDIS_SENTINEL_PASSWORD'),
      },
      credentialsDirectory: secret('REDIS_CREDS_DIR_PATH') || undefined,
      // The library of the original takes 0 for "not set".
      maxRetries: read.integer('REDIS_RETRY_COUNT', 3) || 3,
    },
    keyPrefix: read.text('ARGOCD_REDIS_KEY_PREFIX'),
    compression: parseCompression(read.text('REDIS_COMPRESSION', 'gzip')),
    defaultTtlMs: read.duration('ARGOCD_DEFAULT_CACHE_EXPIRATION', DAY_MS),
    appStateTtlMs: read.duration('ARGOCD_APP_STATE_CACHE_EXPIRATION', HOUR_MS, 0, 10 * HOUR_MS),
    connectionStateTtlMs: read.duration('ARGOCD_SERVER_CONNECTION_STATUS_CACHE_EXPIRATION', HOUR_MS),
    treeShardSize: read.integer('ARGOCD_APPLICATION_TREE_SHARD_SIZE', 0, 0, 1000),
  };
}
