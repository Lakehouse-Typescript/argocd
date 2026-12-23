/** Settings of the cluster cache and its client, with the environment variables that change them. */
import { type Environment, EnvironmentReader } from '../env.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { KubeClientOptions } from './client.ts';

/** How the cluster cache reads from the API server. */
export interface ClusterCacheSettings {
  /** Age after which the next use of the cache reads everything again; 0 for never. */
  resyncMs: number;
  /** Age after which each kind is listed again and its watch restarts; 0 for never. */
  watchResyncMs: number;
  /** For how long the error of a failed sync is reported before the next try. */
  syncRetryMs: number;
  /** Objects per request when listing; 0 for all of them. */
  listPageSize: number;
  /** Kinds that are listed at the same time. */
  listConcurrency: number;
  /** Attempts for each list request that fails for a reason that may go away. */
  listAttempts: number;
  /** Wait longer before each attempt. */
  listBackoff: boolean;
  /** Collects events for a moment and processes them together. */
  batchEvents: boolean;
  /** How long that moment is. */
  eventIntervalMs: number;
}

/** The settings that the application controller uses when nothing is configured. */
export const DEFAULT_CACHE_SETTINGS: Readonly<ClusterCacheSettings> = {
  resyncMs: 12 * 3600_000,
  watchResyncMs: 600_000,
  syncRetryMs: 10_000,
  listPageSize: 500,
  listConcurrency: 50,
  listAttempts: 1,
  listBackoff: false,
  batchEvents: true,
  eventIntervalMs: 100,
};

/**
 * Reads the `ARGOCD_CLUSTER_CACHE_*` variables. Values that make no sense are reported and ignored.
 * `ARGOCD_CLUSTER_CACHE_LIST_PAGE_BUFFER_SIZE` has no effect: pages are processed faster than they can be fetched.
 */
export function cacheSettingsFromEnv(
  env: Environment = process.env,
  logger: Logger = silentLogger,
): ClusterCacheSettings {
  const read = new EnvironmentReader(env, logger);
  const defaults = DEFAULT_CACHE_SETTINGS;
  return {
    resyncMs: read.duration('ARGOCD_CLUSTER_CACHE_RESYNC_DURATION', defaults.resyncMs),
    watchResyncMs: read.duration('ARGOCD_CLUSTER_CACHE_WATCH_RESYNC_DURATION', defaults.watchResyncMs),
    syncRetryMs: read.duration('ARGOCD_CLUSTER_SYNC_RETRY_TIMEOUT_DURATION', defaults.syncRetryMs),
    listPageSize: read.integer('ARGOCD_CLUSTER_CACHE_LIST_PAGE_SIZE', defaults.listPageSize, 0),
    listConcurrency: read.integer('ARGOCD_CLUSTER_CACHE_LIST_SEMAPHORE', defaults.listConcurrency, 0),
    listAttempts: read.integer('ARGOCD_CLUSTER_CACHE_ATTEMPT_LIMIT', defaults.listAttempts, 1),
    listBackoff: read.boolean('ARGOCD_CLUSTER_CACHE_RETRY_USE_BACKOFF', defaults.listBackoff),
    batchEvents: read.boolean('ARGOCD_CLUSTER_CACHE_BATCH_EVENTS_PROCESSING', defaults.batchEvents),
    eventIntervalMs: read.duration(
      'ARGOCD_CLUSTER_CACHE_EVENTS_PROCESSING_INTERVAL',
      defaults.eventIntervalMs,
    ),
  };
}

/**
 * Reads the `ARGOCD_K8S_CLIENT_*`, `ARGOCD_K8S_TCP_*` and `ARGOCD_K8SCLIENT_RETRY_*` variables.
 * `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS` and `ARGOCD_K8S_TCP_KEEPALIVE` have no effect.
 */
export function clientOptionsFromEnv(
  env: Environment = process.env,
  logger: Logger = silentLogger,
): Pick<KubeClientOptions, 'qps' | 'burst' | 'timeouts' | 'retry' | 'serverTimeoutSeconds'> {
  const read = new EnvironmentReader(env, logger);
  const qps = read.number('ARGOCD_K8S_CLIENT_QPS', 50, 0);
  const attempts = read.integer('ARGOCD_K8SCLIENT_RETRY_MAX', 0, 0);
  const serverTimeoutMs = read.duration('ARGOCD_K8S_SERVER_SIDE_TIMEOUT', 0);
  return {
    // The library of the original takes 0 for its own defaults, not for "no limit".
    qps: qps || 5,
    burst: read.integer('ARGOCD_K8S_CLIENT_BURST', Math.trunc(2 * qps), 0) || 10,
    timeouts: {
      connectMs: read.duration('ARGOCD_K8S_TCP_TIMEOUT', 30_000),
      tlsHandshakeMs: read.duration('ARGOCD_K8S_TLS_HANDSHAKE_TIMEOUT', 10_000),
      idleMs: read.duration('ARGOCD_K8S_TCP_IDLE_TIMEOUT', 60_000),
    },
    ...(attempts === 0
      ? {}
      : {
          retry: { attempts, delayMs: read.integer('ARGOCD_K8SCLIENT_RETRY_BASE_BACKOFF', 100, 0) },
        }),
    ...(serverTimeoutMs === 0 ? {} : { serverTimeoutSeconds: Math.ceil(serverTimeoutMs / 1000) }),
  };
}
