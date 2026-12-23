/** Opens the cache that the flags describe. */
import type { OpenCacheContext, RedisMetrics } from '../cache/index.ts';
import { cacheOptionsFromEnv, type OpenCache, openCache } from '../cache/index.ts';
import { parseCompression } from '../cache/redis-cache.ts';
import type { Cli } from '../cli/cli.ts';
import { EnvironmentReader } from '../env.ts';
import { milliseconds, type RedisOptions, type RepoServerRedisOptions, redisFlags } from './flags.ts';

/** Flags of the cache; not every program has all of them. */
export type CacheFlags = RedisOptions & {
  'app-state-cache-expiration'?: bigint;
  'connection-status-cache-expiration'?: bigint;
};

/** Options of {@link openProgramCache}. */
export interface ProgramCacheOptions extends Pick<OpenCacheContext, 'isTwoLevel'> {
  readonly metrics?: RedisMetrics;
  /** Start of the names of the variables with credentials. */
  readonly prefix?: string;
}

/** Opens the cache of a program. Flags win over the environment, which alone has the credentials. */
export function openProgramCache(
  cli: Cli,
  flags: CacheFlags,
  { prefix = '', ...context }: ProgramCacheOptions = {},
): Promise<OpenCache> {
  const options = cacheOptionsFromEnv(cli.env, cli.log, prefix);
  const { redis } = options;
  const directory = redis?.credentialsDirectory;
  cli.log.info(
    directory
      ? `Loading Redis credentials from mounted directory: ${directory}`
      : 'Loading Redis credentials from environment variables',
  );
  const appState = flags['app-state-cache-expiration'];
  const connectionState = flags['connection-status-cache-expiration'];
  return openCache(
    {
      ...options,
      ...(redis && {
        redis: {
          ...redis,
          address: flags.redis || redis.address,
          database: flags.redisdb,
          sentinels: flags.sentinel,
          sentinelMaster: flags.sentinelmaster,
          ...(flags['redis-use-tls'] && {
            tls: {
              caFile: flags['redis-ca-certificate'] || undefined,
              certificateFile: flags['redis-client-certificate'] || undefined,
              keyFile: flags['redis-client-key'] || undefined,
              isInsecure: flags['redis-insecure-skip-tls-verify'],
            },
          }),
        },
      }),
      compression: parseCompression(flags['redis-compress']),
      defaultTtlMs: milliseconds(flags['default-cache-expiration']),
      ...(appState !== undefined && { appStateTtlMs: milliseconds(appState) }),
      ...(connectionState !== undefined && { connectionStateTtlMs: milliseconds(connectionState) }),
    },
    { ...context, logger: cli.log },
  );
}

const REPO_SERVER = 'repo-server-';

/** The flags for the cache of the repo server: those with the prefix that were given, otherwise those without it. */
export function repoServerCacheFlags(cli: Cli, options: RedisOptions & RepoServerRedisOptions): RedisOptions {
  const names = Object.keys(redisFlags(new EnvironmentReader({}))) as (keyof RedisOptions)[];
  return Object.fromEntries(
    names.map((name) => {
      const prefixed = `${REPO_SERVER}${name}` as const;
      return [name, cli.isSet(prefixed) ? options[prefixed] : options[name]];
    }),
  ) as RedisOptions;
}
