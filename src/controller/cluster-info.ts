/** Tells the API server how the clusters of this controller are. */
import type { Application, Cluster, ClusterInfo } from '../api/types.ts';
import type { ClusterCacheStatus } from '../cluster/cache.ts';
import { apiVersionStrings } from '../cluster/discovery.ts';
import { timestamp } from '../duration.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Clusters whose value for this label is `true` get the label {@link KUBERNETES_VERSION_LABEL}. */
const AUTO_LABEL = 'argocd.argoproj.io/auto-label-cluster-info';
const KUBERNETES_VERSION_LABEL = 'argocd.argoproj.io/kubernetes-version';

/** What {@link ClusterInfoUpdater} works with. */
export interface ClusterInfoUpdaterOptions {
  /** The clusters that this controller looks after. */
  clusters: () => readonly Cluster[];
  /** The caches of all clusters. */
  statuses: () => readonly ClusterCacheStatus[];
  /** All applications, also those that another controller looks after. */
  applications: () => Iterable<Application>;
  /** The server of the cluster of an application. Throws when the application does not count. */
  serverOf: (application: Application) => string;
  save: (server: string, info: ClusterInfo) => Promise<void>;
  /** Stores a cluster with new labels. */
  updateCluster: (cluster: Cluster) => Promise<unknown>;
  logger?: Logger;
}

/** Stores the state of each cluster. */
export class ClusterInfoUpdater {
  readonly #options: ClusterInfoUpdaterOptions;
  readonly #logger: Logger;

  constructor(options: ClusterInfoUpdaterOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Stores the current state of all clusters. Failures are logged: the next update follows soon. */
  async update(): Promise<void> {
    const clusters = this.#options.clusters();
    if (clusters.length === 0) return;
    const statuses = new Map(this.#options.statuses().map((status) => [status.server, status]));
    const counts = this.#countApplications();
    await Promise.all(
      clusters.map(async (cluster) => {
        const { server } = cluster;
        const status = statuses.get(server);
        try {
          await this.#options.save(server, clusterInfo(status, counts.get(server) ?? 0));
        } catch (error) {
          this.#logger.warn(`Failed to save cluster info: ${errorMessage(error)}`, { server });
          return;
        }
        await this.#label(cluster, status);
      }),
    );
  }

  #countApplications(): Map<string, number> {
    const { applications, serverOf } = this.#options;
    const counts = new Map<string, number>();
    for (const application of applications()) {
      try {
        const server = serverOf(application);
        counts.set(server, (counts.get(server) ?? 0) + 1);
      } catch {
        // The application has a condition that tells the reason.
      }
    }
    return counts;
  }

  /** Keeps the label with the version of Kubernetes up to date, for users who ask for that. */
  async #label(cluster: Cluster, status: ClusterCacheStatus | undefined): Promise<void> {
    const { labels = {} } = cluster;
    const version = status?.serverVersion ?? '';
    if (version === '' || labels[AUTO_LABEL] !== 'true' || labels[KUBERNETES_VERSION_LABEL] === version)
      return;
    try {
      await this.#options.updateCluster({
        ...cluster,
        labels: { ...labels, [KUBERNETES_VERSION_LABEL]: version },
      });
    } catch (error) {
      this.#logger.warn(`Failed to update cluster labels: ${errorMessage(error)}`, {
        server: cluster.server,
      });
    }
  }
}

/** What users see about a cluster. */
export function clusterInfo(status: ClusterCacheStatus | undefined, applicationsCount: number): ClusterInfo {
  const attemptedAt = timestamp();
  if (!status) {
    const message = applicationsCount === 0 ? 'Cluster has no applications and is not being monitored.' : '';
    return { connectionState: { status: 'Unknown', message, attemptedAt }, applicationsCount };
  }
  const { serverVersion, apiResources, lastSyncTime, syncError, apisCount, resourcesCount } = status;
  const apiVersions = apiVersionStrings(apiResources, true);
  return {
    connectionState: {
      status: !lastSyncTime ? 'Unknown' : syncError ? 'Failed' : 'Successful',
      message: lastSyncTime && syncError ? syncError.message : '',
      attemptedAt,
    },
    ...(serverVersion && { serverVersion }),
    applicationsCount,
    ...(apiVersions.length > 0 && { apiVersions }),
    ...(lastSyncTime &&
      !syncError && { cacheInfo: { resourcesCount, apisCount, lastCacheSyncTime: timestamp(lastSyncTime) } }),
  };
}
