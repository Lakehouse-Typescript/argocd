/** Connections of the API server to the clusters that applications are deployed to. */
import { isDeepStrictEqual } from 'node:util';
import type { Cluster } from '../api/types.ts';
import { ResourceOperations } from '../cluster/apply.ts';
import { KubeClient, type KubeClientOptions } from '../cluster/client.ts';
import { type ClusterConnection, connectionForCluster } from '../cluster/config.ts';
import { Discovery } from '../cluster/discovery.ts';
import { type Logger, silentLogger } from '../log.ts';

/** What can be done with one cluster. */
export interface ClusterAccess {
  readonly client: KubeClient;
  readonly discovery: Discovery;
  /** Reads, applies and deletes objects of any kind. */
  readonly operations: ResourceOperations;
}

/** Options of {@link ClusterClients}. */
export interface ClusterClientsOptions {
  /** Finds out how to reach a cluster; by default from its own configuration. */
  readonly connect?: (cluster: Pick<Cluster, 'server' | 'config'>) => ClusterConnection;
  readonly client?: KubeClientOptions;
  readonly logger?: Logger;
}

interface Entry extends ClusterAccess {
  readonly config: Cluster['config'];
}

/** Keeps one client per cluster. */
export class ClusterClients implements AsyncDisposable {
  readonly #connect: NonNullable<ClusterClientsOptions['connect']>;
  readonly #options: KubeClientOptions;
  readonly #logger: Logger;
  readonly #entries = new Map<string, Entry>();

  constructor({ connect, client = {}, logger = silentLogger }: ClusterClientsOptions = {}) {
    this.#connect = connect ?? ((cluster) => connectionForCluster(cluster));
    this.#options = { userAgent: 'argocd-server', logger, ...client };
    this.#logger = logger;
  }

  /**
   * The connection to a cluster, which stays the same until its configuration changes. Do not close its client.
   *
   * @param impersonate User name to act as, such as `system:serviceaccount:guestbook:deployer`.
   */
  get(cluster: Pick<Cluster, 'server' | 'config'>, impersonate = ''): ClusterAccess {
    let entry = this.#entries.get(cluster.server);
    if (entry === undefined || !isDeepStrictEqual(entry.config, cluster.config)) {
      // Logs and terminals go on with the old client. Its connections end when they are idle.
      entry = { ...this.#access(this.connect(cluster)), config: cluster.config };
      this.#entries.set(cluster.server, entry);
    }
    if (impersonate === '') return entry;
    return this.#access(entry.client.derive({ impersonate: { userName: impersonate } }), entry.discovery);
  }

  /** A new client, for example to try a configuration that is not stored yet. The caller closes it. */
  connect(cluster: Pick<Cluster, 'server' | 'config'>): KubeClient {
    return new KubeClient(this.#connect(cluster), this.#options);
  }

  #access(client: KubeClient, discovery = new Discovery(client, this.#logger)): ClusterAccess {
    return {
      client,
      discovery,
      operations: new ResourceOperations(client, { discovery, logger: this.#logger }),
    };
  }

  /** Aborts all requests and closes the connections. */
  close(): void {
    for (const { client } of this.#entries.values()) client.close();
    this.#entries.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
