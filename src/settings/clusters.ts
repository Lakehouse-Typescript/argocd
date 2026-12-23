/** The clusters that Argo CD deploys to. */
import type { Cluster, ClusterInfo } from '../api/types.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { type KubernetesObject, labelsOf, nameOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { trimSlashes } from '../project/destinations.ts';
import { clusterFromSecret, clusterToSecret, withConfigHash } from './cluster-secrets.ts';
import type { SettingsManager } from './manager.ts';
import type { ObjectChange } from './object-store.ts';
import { secretData } from './objects.ts';
import { clusterSecretName, isManagedByArgoCd } from './secret-names.ts';
import { newObject, SECRET_TYPE_LABEL } from './settings-store.ts';
import { StatusError } from './status-error.ts';
import { formatTimestamp } from './time.ts';

/** Name of the cluster that Argo CD runs in. */
export const IN_CLUSTER_NAME = 'in-cluster';
/** URL of the cluster that Argo CD runs in. */
export const IN_CLUSTER_SERVER = 'https://kubernetes.default.svc';

/** What is known about the cluster that Argo CD runs in. */
export type LocalClusterInfo = Pick<ClusterInfo, 'connectionState' | 'serverVersion'>;

/** Gets told about changes of clusters. */
export interface ClusterHandlers {
  added(cluster: Cluster): void;
  changed(before: Cluster, after: Cluster): void;
  /** Gets the URL of the cluster. */
  deleted(server: string): void;
}

interface Entry {
  readonly secret: KubernetesObject;
  readonly cluster: Cluster;
}

interface Index {
  /** The secrets that the index was made from. */
  readonly from: readonly KubernetesObject[];
  readonly entries: readonly Entry[];
  readonly byServer: ReadonlyMap<string, Entry>;
}

/** Reads clusters from memory and stores them in secrets. The clusters are shared: change copies only. */
export class Clusters {
  readonly #settings: SettingsManager;
  readonly #local: LocalClusterInfo;
  readonly #logger: Logger;
  /** By secret; `undefined` for secrets that cannot be read. */
  readonly #clusters = new WeakMap<KubernetesObject, { readonly cluster: Cluster | undefined }>();
  #index: Index | undefined;

  constructor(settings: SettingsManager, local: LocalClusterInfo, logger: Logger) {
    this.#settings = settings;
    this.#local = local;
    this.#logger = logger;
  }

  get #store() {
    return this.#settings.store;
  }

  #read(secret: KubernetesObject): Cluster | undefined {
    const known = this.#clusters.get(secret);
    if (known) return known.cluster;
    let cluster: Cluster | undefined;
    try {
      cluster = clusterFromSecret(secret, this.#logger);
    } catch (error) {
      this.#logger.warn(`Failed to convert secret ${nameOf(secret)} to cluster: ${errorMessage(error)}`);
    }
    this.#clusters.set(secret, { cluster });
    return cluster;
  }

  #indexed(): Index {
    const from = this.#store.clusterSecrets.list();
    if (this.#index?.from !== from) {
      const entries = from.flatMap((secret): Entry[] => {
        const cluster = this.#read(secret);
        return cluster ? [{ secret, cluster }] : [];
      });
      const byServer = new Map<string, Entry>();
      for (const entry of entries)
        if (!byServer.has(entry.cluster.server)) byServer.set(entry.cluster.server, entry);
      this.#index = { from, entries, byServer };
    }
    return this.#index;
  }

  /** The cluster that Argo CD runs in, when it has no secret. */
  #localCluster(): Cluster {
    const { serverVersion, connectionState } = this.#local;
    return withConfigHash({
      server: IN_CLUSTER_SERVER,
      name: IN_CLUSTER_NAME,
      config: { tlsClientConfig: { insecure: false } },
      info: {
        connectionState: {
          status: 'Successful',
          message: '',
          ...connectionState,
          attemptedAt: formatTimestamp(new Date()),
        },
        ...(serverVersion !== undefined && { serverVersion }),
        applicationsCount: 0,
      },
    });
  }

  /** All clusters, with the one that Argo CD runs in unless it is disabled. */
  list(): Cluster[] {
    const isEnabled = this.#settings.isInClusterEnabled();
    const { entries, byServer } = this.#indexed();
    const clusters = entries
      .map(({ cluster }) => cluster)
      .filter(({ server }) => isEnabled || server !== IN_CLUSTER_SERVER);
    return isEnabled && !byServer.has(IN_CLUSTER_SERVER) ? [...clusters, this.#localCluster()] : clusters;
  }

  /** The cluster with this URL. Throws NOT_FOUND. */
  get(server: string): Cluster {
    const isLocal = server === IN_CLUSTER_SERVER;
    if (isLocal && !this.#settings.isInClusterEnabled())
      throw new StatusError('NotFound', `cluster ${quote(server)} is disabled`);
    const entry = this.#indexed().byServer.get(trimSlashes(server));
    if (entry) return entry.cluster;
    if (isLocal) return this.#localCluster();
    throw new StatusError('NotFound', `cluster ${quote(server)} not found`);
  }

  /** The secret that stores the cluster; `undefined` for the one that Argo CD runs in and for unknown ones. */
  secretOf(server: string): KubernetesObject | undefined {
    return this.#indexed().byServer.get(trimSlashes(server))?.secret;
  }

  /**
   * The UID of the secret that stores the cluster, by which the original identifies clusters. Empty for the cluster
   * that Argo CD runs in when it has no secret, and for unknown ones. Up to date in {@link ClusterHandlers} as well.
   */
  idOf(server: string): string {
    return this.secretOf(server)?.metadata?.uid ?? '';
  }

  /** The clusters that belong to one project only. */
  ofProject(project: string): Cluster[] {
    if (project === '') return [];
    return this.#indexed()
      .entries.filter(({ cluster }) => cluster.project === project)
      .map(({ cluster }) => cluster);
  }

  /** URLs of all clusters with this name. */
  serversByName(name: string): string[] {
    if (name === '') return [];
    const isEnabled = this.#settings.isInClusterEnabled();
    const servers = this.#indexed()
      .entries.filter(({ cluster }) => cluster.name === name)
      .map(({ cluster }) => cluster.server)
      .filter((server) => isEnabled || server !== IN_CLUSTER_SERVER);
    return servers.length === 0 && name === IN_CLUSTER_NAME && isEnabled ? [IN_CLUSTER_SERVER] : servers;
  }

  /** Stores a new cluster. Throws ALREADY_EXISTS. */
  async create(cluster: Cluster, signal?: AbortSignal): Promise<Cluster> {
    if (cluster.server === IN_CLUSTER_SERVER && !this.#settings.isInClusterEnabled())
      throw new StatusError('InvalidArgument', 'cannot register cluster: in-cluster has been disabled');
    const secret = clusterToSecret(cluster, newObject('Secret', clusterSecretName(cluster.server)));
    try {
      return clusterFromSecret(await this.#store.save(secret, signal), this.#logger);
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw error;
      throw new StatusError('AlreadyExists', `cluster ${quote(cluster.server)} already exists`);
    }
  }

  /** Replaces a cluster, or stores it when it is new. */
  async update(cluster: Cluster, signal?: AbortSignal): Promise<Cluster> {
    let secret: KubernetesObject;
    try {
      secret = await this.#latestSecret(cluster.server, signal);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return await this.create(cluster, signal);
      throw error;
    }
    return clusterFromSecret(await this.#store.save(clusterToSecret(cluster, secret), signal), this.#logger);
  }

  /** Forgets a cluster. A secret that Argo CD did not create stays, without the label. Throws NOT_FOUND. */
  async delete(server: string, signal?: AbortSignal): Promise<void> {
    await deleteOrRelease(this.#settings, await this.#latestSecret(server, signal), signal);
  }

  async #latestSecret(server: string, signal: AbortSignal | undefined): Promise<KubernetesObject> {
    const name = nameOf(this.secretOf(server) ?? {});
    const notFound = (): StatusError => new StatusError('NotFound', `cluster ${quote(server)} not found`);
    if (name === '') throw notFound();
    try {
      return await this.#store.refresh('Secret', name, signal);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) throw notFound();
      if (isArgoError(error, 'ABORTED')) throw error;
      const reason = `failed to get cluster secret ${name}: ${errorMessage(error)}`;
      throw new StatusError('Internal', reason, { cause: error });
    }
  }

  /** Reports all clusters as added, and then every change. Returns how to stop that. */
  watch(handlers: ClusterHandlers): () => void {
    const isLocalEnabled = this.#settings.isInClusterEnabled();
    let local = isLocalEnabled ? this.get(IN_CLUSTER_SERVER) : this.#localCluster();
    if (isLocalEnabled) handlers.added(local);
    const setLocal = (cluster: Cluster): void => {
      if (isLocalEnabled) handlers.changed(local, cluster);
      local = cluster;
    };
    const handle = ({ before, after }: ObjectChange): void => {
      if (after === undefined) {
        const server = trimSlashes(secretData(before).get('server') ?? '');
        if (server === IN_CLUSTER_SERVER) setLocal(this.#localCluster());
        else handlers.deleted(server);
        return;
      }
      const cluster = this.#read(after);
      const previous = before && this.#read(before);
      if (cluster === undefined) return;
      if (cluster.server === IN_CLUSTER_SERVER) setLocal(cluster);
      else if (previous) handlers.changed(previous, cluster);
      else handlers.added(cluster);
    };
    const stop = this.#store.clusterSecrets.onChange(handle);
    for (const { cluster } of this.#indexed().entries)
      if (cluster.server !== IN_CLUSTER_SERVER) handlers.added(cluster);
    return stop;
  }
}

/** Deletes a secret of Argo CD, or takes the label from one that somebody else created. */
export async function deleteOrRelease(
  settings: SettingsManager,
  secret: KubernetesObject,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isManagedByArgoCd(secret)) {
    await settings.store.deleteSecret(nameOf(secret), signal);
    return;
  }
  const { [SECRET_TYPE_LABEL]: _type, ...labels } = labelsOf(secret);
  await settings.store.save({ ...secret, metadata: { ...secret.metadata, labels } }, signal);
}

/** The numbers of a version such as `v1.37.0+k3s1`; `undefined` when it has none. */
const plainVersion = (version: string): string | undefined =>
  /^\s*v?((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+)/.exec(version)?.[1];

/** Asks the cluster that Argo CD runs in for its version. A failure becomes part of the answer. */
export async function readLocalCluster(
  getVersion: (signal?: AbortSignal) => Promise<string>,
  logger: Logger,
  signal?: AbortSignal,
): Promise<LocalClusterInfo> {
  try {
    const version = await getVersion(signal);
    const serverVersion = plainVersion(version);
    if (serverVersion === undefined) logger.warn(`Failed to parse Kubernetes server version: ${version}`);
    return serverVersion === undefined ? {} : { serverVersion };
  } catch (error) {
    if (error instanceof ArgoError && error.code === 'ABORTED') throw error;
    return { connectionState: { status: 'Failed', message: errorMessage(error), attemptedAt: null } };
  }
}
