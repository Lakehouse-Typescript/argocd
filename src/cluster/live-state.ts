/**
 * The live state of all clusters, as the application controller needs it: a {@link ClusterCache} per cluster, which
 * knows what belongs to which application. Port of `controller/cache`.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Application, Cluster, HostInfo, ResourceNode } from '../api/types.ts';
import { instanceName, qualifiedName } from '../application/index.ts';
import type { ClusterOperations, ControllerSettings, LiveCluster, LiveState } from '../controller/ports.ts';
import { createNormalizer, type Normalizer, type ResourceOverrides } from '../diff/ignore.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { type HealthOverride, resourceHealthOrUnknown } from '../health/index.ts';
import { gvkOf, type KubernetesObject, type ResourceKey } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { TypeParser } from '../smd/index.ts';
import { getAppName } from '../tracking/index.ts';
import { ResourceOperations, type WriteGate } from './apply.ts';
import { ClusterCache, type ClusterCacheScope, type ClusterCacheStatus, type RespectRbac } from './cache.ts';
import type { ClusterCacheSettings } from './cache-settings.ts';
import { KubeClient, type KubeClientOptions, type SentRequest } from './client.ts';
import { type ConnectCluster, connectionForCluster } from './config.ts';
import { apiVersionStrings, wrap } from './discovery.ts';
import { applicationOf } from './hierarchy.ts';
import { detailsOf, isIrrelevantUpdate, manifestHash, mayIgnoreUpdates, type ResourceInfo } from './info.ts';
import type { ObjectReference, Resource } from './resource.ts';
import { hostsOf, resourceNodeOf } from './resource-node.ts';

/** The settings that decide what the caches keep. */
export interface LiveStateSettings
  extends Pick<
    ControllerSettings,
    'getAppInstanceLabelKey' | 'getTrackingMethod' | 'getInstallationId' | 'getResourceOverrides'
  > {
  /** Must return the same object as long as the filter has not changed: a new one makes the caches start again. */
  getResourcesFilter: ControllerSettings['getResourcesFilter'];
  /** Labels to show for each object, from `resource.customLabels`. */
  getResourceCustomLabels(): readonly string[];
  /** From `resource.respectRBAC`. */
  getRespectRbac(): RespectRbac;
  /** From `resource.ignoreResourceUpdatesEnabled`. */
  isIgnoreResourceUpdatesEnabled(): boolean;
  /** Overrides whose `IgnoreDifferences` has the rules of `ignoreResourceUpdates`. */
  getIgnoreResourceUpdatesOverrides(): ResourceOverrides;
  isManifestCompressionEnabled(): boolean;
}

/** Options of {@link ClusterLiveState}. */
export interface LiveStateOptions {
  settings: LiveStateSettings;
  /** Namespace of Argo CD itself. Applications elsewhere have the namespace in their instance name. */
  namespace: string;
  /** Turns the settings for resource kinds into custom health checks. */
  healthOverride?: (overrides: ResourceOverrides) => HealthOverride;
  /**
   * Called when an object has changed. `changes` has the instance names of the applications it belongs to, with true
   * when the application itself deploys the object. It is empty for objects without an application, which matter to
   * applications that watch for orphaned resources.
   */
  onApplicationsChanged?: (changes: ReadonlyMap<string, boolean>, reference: ObjectReference) => void;
  /** Instance names of the applications in a cluster that have this custom resource definition among their resources. */
  applicationsWithDefinition?: (server: string, name: string) => Iterable<string>;
  /** False for clusters that another replica of the controller takes care of. */
  isManagedCluster?: (cluster: Cluster) => boolean;
  /** For metrics: an event of a kind arrived. */
  onEvent?: (server: string, group: string, kind: string) => void;
  /** For metrics: a number of events was processed. */
  onEventsProcessed?: (server: string, durationMs: number, count: number) => void;
  /** Limits how many writes run at the same time in all clusters. */
  gate?: WriteGate | undefined;
  /** For metrics: a request was sent to a cluster while working on an application. */
  onApplicationRequest?:
    | ((application: Application, server: string, request: SentRequest) => void)
    | undefined;
  cache?: Partial<ClusterCacheSettings>;
  client?: KubeClientOptions;
  /** Finds out how to reach a cluster; by default from its configuration. */
  connect?: ConnectCluster;
  /** Longest run of one jq expression of `ignoreResourceUpdates`. */
  jqTimeoutMs?: number;
  logger?: Logger;
}

/** The settings in the form in which every object needs them. */
interface Rules {
  labelKey: string;
  trackingMethod: string;
  installationId: string;
  customLabels: readonly string[];
  overrides: ResourceOverrides;
  ignoredUpdates: ResourceOverrides | undefined;
  scope: Pick<ClusterCacheScope, 'filter' | 'respectRbac' | 'compressManifests'>;
}

/** Functions made from {@link Rules}. */
interface Checks {
  health: HealthOverride | undefined;
  /** Removes the fields whose changes are ignored; `undefined` when every change counts. */
  normalize: Normalizer | undefined;
}

interface Entry {
  cluster: Cluster;
  live: CachedCluster;
}

/**
 * Keeps one cache per cluster, which starts when the cluster is first asked for. Tell it about changed clusters and
 * settings with {@link updateCluster}, {@link removeCluster} and {@link settingsChanged}.
 */
export class ClusterLiveState implements LiveState, AsyncDisposable {
  readonly #options: LiveStateOptions;
  readonly #logger: Logger;
  readonly #clusters = new Map<string, Entry>();
  #rules: Rules;
  #checks: Checks;
  #isClosed = false;

  constructor(options: LiveStateOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
    this.#rules = this.#readRules();
    this.#checks = this.#createChecks(this.#rules);
  }

  /** Waits until the objects of the cluster are known. Throws when the cluster cannot be read. */
  async getCluster(cluster: Cluster, signal?: AbortSignal): Promise<LiveCluster> {
    const { live } = this.#clusters.get(cluster.server) ?? this.#open(cluster);
    try {
      await live.cache.ensureSynced(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw wrap('error synchronizing cache state ', error);
    }
    return live;
  }

  #open(cluster: Cluster): Entry {
    if (this.#isClosed) throw new ArgoError('ABORTED', 'the live state was closed');
    const { server } = cluster;
    if (this.#options.isManagedCluster?.(cluster) === false)
      throw new ArgoError(
        'FAILED_PRECONDITION',
        `error getting cluster: controller is configured to ignore cluster ${server}`,
      );
    const { onEvent, onEventsProcessed } = this.#options;
    const client = this.#createClient(cluster);
    const cache = new ClusterCache({
      ...this.#scopeOf(cluster, client),
      settings: this.#options.cache,
      onResourceUpdated: (after, before, siblings) => this.#notify(server, after, before, siblings),
      onEvent: ({ object }) => {
        const { group, kind } = gvkOf(object);
        onEvent?.(server, group, kind);
      },
      onEventsProcessed: (duration, count) => onEventsProcessed?.(server, duration, count),
      logger: this.#logger.with({ server }),
    });
    const live = new CachedCluster(server, cache, client, this.#options);
    const entry = { cluster, live };
    this.#clusters.set(server, entry);
    return entry;
  }

  #createClient(cluster: Cluster): KubeClient {
    const options = {
      userAgent: 'argocd-application-controller',
      logger: this.#logger,
      // The cache reads all kinds, also those that are deprecated.
      onWarning: (text: string) => this.#logger.debug(text),
      ...this.#options.client,
    };
    const { connect = connectionForCluster } = this.#options;
    try {
      return new KubeClient(connect(cluster), options);
    } catch (error) {
      throw wrap('error getting cluster: error getting cluster RESTConfig', error);
    }
  }

  #scopeOf({ namespaces, clusterResources }: Cluster, client: KubeClient): ClusterCacheScope {
    const describe: ClusterCacheScope['describe'] = (object, isRoot) => this.#describe(object, isRoot);
    return { ...this.#rules.scope, client, namespaces, clusterResources, describe };
  }

  /**
   * Takes over a changed cluster. The cache starts again when the credentials or the namespaces changed or when a user
   * asked for it. Clusters that were never asked for are ignored.
   */
  updateCluster(cluster: Cluster): void {
    const entry = this.#clusters.get(cluster.server);
    if (!entry) return;
    if (this.#options.isManagedCluster?.(cluster) === false) {
      this.removeCluster(cluster.server);
      return;
    }
    const previous = entry.cluster;
    const { cache } = entry.live;
    entry.cluster = cluster;
    const hasNewConfig = !isDeepStrictEqual(previous.config, cluster.config);
    const hasNewScope =
      !isDeepStrictEqual(previous.namespaces ?? [], cluster.namespaces ?? []) ||
      (previous.clusterResources ?? false) !== (cluster.clusterResources ?? false);
    const { lastSyncTime } = cache.status();
    const refreshRequested = Date.parse(cluster.refreshRequestedAt ?? '');
    const isOutdated = lastSyncTime !== undefined && lastSyncTime.getTime() < refreshRequested;
    if (!hasNewConfig && !hasNewScope && !isOutdated) return;

    if (hasNewConfig) {
      try {
        // Running syncs go on with the old client, so it is not closed. Its connections end when they are idle.
        entry.live.client = this.#createClient(cluster);
      } catch (error) {
        this.#logger.error('error getting cluster REST config', { error: errorMessage(error) });
      }
    }
    const { client } = entry.live;
    const { namespaces, clusterResources } = cluster;
    cache.invalidate({ namespaces, clusterResources, ...(hasNewConfig ? { client } : {}) });
    cache.ensureSynced().catch(() => undefined); // the next user of the cluster gets the error
  }

  /** Forgets a cluster. */
  removeCluster(server: string): void {
    this.#clusters.get(server)?.live.cache.close();
    this.#clusters.delete(server);
  }

  /** Reads the settings again and makes the caches start again if one of them changed that matters here. */
  settingsChanged(): void {
    const rules = this.#readRules();
    if (sameRules(rules, this.#rules)) return;
    this.#rules = rules;
    this.#checks = this.#createChecks(rules);
    this.#logger.info('invalidating live state cache');
    for (const { live } of this.#clusters.values()) live.cache.invalidate(rules.scope);
  }

  /** The state of every cache. */
  statuses(): ClusterCacheStatus[] {
    return Array.from(this.#clusters, ([server, { live }]) => ({ ...live.cache.status(), server }));
  }

  /** Stops all caches and closes their connections. */
  close(): void {
    this.#isClosed = true;
    for (const { live } of this.#clusters.values()) {
      live.cache.close();
      live.client.close();
    }
    this.#clusters.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Settings

  #readRules(): Rules {
    const { settings } = this.#options;
    return {
      labelKey: settings.getAppInstanceLabelKey(),
      trackingMethod: settings.getTrackingMethod(),
      installationId: settings.getInstallationId(),
      customLabels: settings.getResourceCustomLabels(),
      overrides: settings.getResourceOverrides(),
      ignoredUpdates: settings.isIgnoreResourceUpdatesEnabled()
        ? settings.getIgnoreResourceUpdatesOverrides()
        : undefined,
      scope: {
        filter: settings.getResourcesFilter(),
        respectRbac: settings.getRespectRbac(),
        compressManifests: settings.isManifestCompressionEnabled(),
      },
    };
  }

  #createChecks({ overrides, ignoredUpdates }: Rules): Checks {
    const { healthOverride, jqTimeoutMs } = this.#options;
    const health = healthOverride?.(overrides);
    if (!ignoredUpdates) return { health, normalize: undefined };
    try {
      const options = { logger: this.#logger, ...(jqTimeoutMs === undefined ? {} : { jqTimeoutMs }) };
      return { health, normalize: createNormalizer([], ignoredUpdates, options) };
    } catch (error) {
      this.#logger.error('Failed to generate manifest hash', { error: errorMessage(error) });
      return { health, normalize: undefined };
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Objects

  #describe(object: KubernetesObject, isRoot: boolean): { info: ResourceInfo; keepManifest: boolean } {
    const { labelKey, trackingMethod, installationId, customLabels } = this.#rules;
    const trackedBy = getAppName(object, labelKey, trackingMethod, installationId);
    const appName = isRoot ? trackedBy : '';
    const info: ResourceInfo = {
      ...detailsOf(object, customLabels),
      appName,
      health: resourceHealthOrUnknown(object, this.#checks.health),
      manifestHash: this.#hash(object, trackedBy),
    };
    // Custom resource definitions carry no tracking information, but their manifests are compared all the same.
    return { info, keepManifest: appName !== '' || object.kind === 'CustomResourceDefinition' };
  }

  #hash(object: KubernetesObject, trackedBy: string): string | undefined {
    const { normalize } = this.#checks;
    if (!normalize || !mayIgnoreUpdates(object, trackedBy)) return undefined;
    try {
      return manifestHash(object, normalize);
    } catch (error) {
      this.#logger.error('Failed to generate manifest hash', { error: errorMessage(error) });
      return undefined;
    }
  }

  /** Finds out which applications an update concerns. */
  #notify(
    server: string,
    after: Resource | undefined,
    before: Resource | undefined,
    siblings: ReadonlyMap<string, Resource>,
  ): void {
    const current = after ?? before;
    const { onApplicationsChanged, applicationsWithDefinition } = this.#options;
    if (!onApplicationsChanged || !current) return;
    if (before && after && isIrrelevantUpdate(before.info, after.info)) return;
    const changes = new Map<string, boolean>();
    const { group, apiVersion, kind, namespace, name, uid } = current;
    if (group !== '' || kind !== 'Endpoints') {
      for (const resource of [after, before]) {
        const application = resource ? applicationOf(resource, siblings) : '';
        if (!resource || application === '') continue;
        const isDeployed = resource.info.appName !== '' && resource.owners.length === 0;
        changes.set(application, isDeployed || changes.get(application) === true);
      }
    }
    // The applications that deploy a definition track it only by name.
    if (changes.size === 0 && group === 'apiextensions.k8s.io' && kind === 'CustomResourceDefinition')
      for (const application of applicationsWithDefinition?.(server, name) ?? [])
        changes.set(application, true);
    onApplicationsChanged(changes, { apiVersion, kind, namespace, name, uid });
  }
}

/** Filters are compared by identity, everything else by value. */
function sameRules(a: Rules, b: Rules): boolean {
  const { filter: filterA, ...scopeA } = a.scope;
  const { filter: filterB, ...scopeB } = b.scope;
  return filterA === filterB && isDeepStrictEqual({ ...a, scope: scopeA }, { ...b, scope: scopeB });
}

/** A cluster whose state comes from a {@link ClusterCache}. */
class CachedCluster implements LiveCluster {
  readonly server: string;
  readonly cache: ClusterCache;
  /** Replaced when the credentials of the cluster change. */
  client: KubeClient;
  readonly #options: LiveStateOptions;
  #versions: { of: ClusterCache['apiResources']; texts: readonly string[] } | undefined;

  constructor(server: string, cache: ClusterCache, client: KubeClient, options: LiveStateOptions) {
    this.server = server;
    this.cache = cache;
    this.client = client;
    this.#options = options;
  }

  get kubeVersion(): string {
    return this.cache.serverVersion;
  }

  get apiVersions(): readonly string[] {
    const { apiResources } = this.cache;
    if (this.#versions?.of !== apiResources)
      this.#versions = { of: apiResources, texts: apiVersionStrings(apiResources, true) };
    return this.#versions.texts;
  }

  get types(): TypeParser | undefined {
    return this.cache.types;
  }

  isNamespaced(group: string, kind: string): boolean | undefined {
    return this.cache.isNamespaced(group, kind);
  }

  getManagedLiveObjects(
    application: Application,
    targets: readonly KubernetesObject[],
  ): Promise<Map<string, KubernetesObject>> {
    return this.cache.getManagedLiveObjects(targets, instanceName(application, this.#options.namespace));
  }

  getNamespaceTopLevelResources(namespace: string): Map<string, ResourceNode> {
    const siblings = this.cache.inNamespace(namespace);
    const nodes = new Map<string, ResourceNode>();
    for (const [key, resource] of siblings)
      if (resource.owners.length === 0) nodes.set(key, resourceNodeOf(resource, siblings));
    return nodes;
  }

  iterateHierarchy(
    keys: Iterable<ResourceKey>,
    visit: (node: ResourceNode, instanceName: string) => boolean,
  ): void {
    this.cache.iterateHierarchy(keys, (resource, siblings) =>
      visit(resourceNodeOf(resource, siblings), applicationOf(resource, siblings)),
    );
  }

  getHosts(pods: ReadonlySet<string>, nodeLabels: readonly string[]): HostInfo[] {
    return hostsOf(this.cache, pods, nodeLabels);
  }

  operations(application: Application, impersonate?: string): ClusterOperations {
    const { gate, onApplicationRequest, logger = silentLogger } = this.#options;
    const client = this.client.derive({
      ...(impersonate === undefined ? {} : { impersonate: { userName: impersonate } }),
      onRequest:
        onApplicationRequest && ((request) => onApplicationRequest(application, this.server, request)),
      onWarning: (text) => logger.warn(text, { application: qualifiedName(application) }),
    });
    return new ResourceOperations(client, { discovery: this.cache.discovery, gate, logger });
  }
}
