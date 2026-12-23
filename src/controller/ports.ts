/** What the controller needs from the settings, the credentials store, the clusters and the state cache. */
import type {
  Application,
  ApplicationDestination,
  ApplicationTree,
  AppProject,
  Cluster,
  HelmOptions,
  HostInfo,
  KustomizeOptions,
  OperationState,
  RepoCreds,
  Repository,
  ResourceDiff,
  ResourceNode,
} from '../api/types.ts';
import type { ResourceOverrides } from '../diff/ignore.ts';
import type { ServerSideDryRun } from '../diff/server-side.ts';
import type { KubernetesObject, ResourceKey } from '../kube/types.ts';
import type { PermissionSource } from '../project/validate-application.ts';
import type { TypeParser } from '../smd/index.ts';
import type { SyncCluster } from '../sync/types.ts';

/** Which resources Argo CD ignores altogether, from `resource.exclusions`, `resource.inclusions` and selectors. */
export interface ResourcesFilter {
  isExcludedResource(group: string, kind: string, server: string): boolean;
  /** Label selector that live objects of the kind are watched with; empty for all of them. */
  getLabelSelector(group: string, kind: string, server: string): string;
}

/** Settings from `argocd-cm`. All getters answer from memory. */
export interface ControllerSettings {
  getAppInstanceLabelKey(): string;
  getTrackingMethod(): string;
  getInstallationId(): string;
  /** By `group/kind`, or the kind alone for the core group. */
  getResourceOverrides(): ResourceOverrides;
  getResourcesFilter(): ResourcesFilter;
  getResourceCompareOptions(): { ignoreAggregatedRoles: boolean };
  getEnabledSourceTypes(): Record<string, boolean>;
  getKustomizeSettings(): KustomizeOptions;
  getHelmSettings(): HelmOptions;
  getSensitiveAnnotations(): string[];
  getAllowedNodeLabels(): string[];
  isImpersonationEnabled(): boolean;
  /** True when a sync must fail rather than use the controller's own account, if no service account matches. */
  isImpersonationEnforced(): boolean;
}

/** Repositories and clusters with their credentials, from the secrets in Argo CD's namespace. */
export interface ControllerDatabase extends PermissionSource {
  /** Finds the cluster of a destination, by its server or its name. */
  getDestinationCluster(destination: ApplicationDestination): Promise<Cluster>;
  /** Clusters that belong to one project only. */
  getProjectClusters(project: string): readonly Cluster[];
  /** The repository with its credentials; one without any when the URL is not known. */
  getRepository(url: string, project: string): Promise<Repository>;
  listHelmRepositories(): Promise<Repository[]>;
  listOciRepositories(): Promise<Repository[]>;
  getAllHelmRepositoryCredentials(): Promise<RepoCreds[]>;
  getAllOciRepositoryCredentials(): Promise<RepoCreds[]>;
}

/** Writes to a cluster, and asks it what a write would do. */
export interface ClusterOperations extends SyncCluster {
  /** What a server-side apply would leave in the cluster, with its `metadata.managedFields`. */
  dryRunApply: ServerSideDryRun;
  /**
   * Creates an object as it is, unlike `create` without the checks of kubectl. Throws an API error with the reason
   * `AlreadyExists` when the name is taken.
   */
  createObject(object: KubernetesObject, signal?: AbortSignal): Promise<KubernetesObject>;
}

/** The live state of one cluster. */
export interface LiveCluster {
  readonly server: string;
  /** Version of Kubernetes, such as `v1.37.4`. */
  readonly kubeVersion: string;
  /** Everything the API server offers, as `group/version` and `group/version/Kind`, for rendering charts. */
  readonly apiVersions: readonly string[];
  /** The schema of the cluster. */
  readonly types: TypeParser | undefined;
  /** `undefined` for a kind that the cluster does not know. */
  isNamespaced(group: string, kind: string): boolean | undefined;
  /** Live objects that belong to the application, and those that have the same key as one of the targets. */
  getManagedLiveObjects(
    application: Application,
    targets: readonly KubernetesObject[],
  ): Promise<Map<string, KubernetesObject>>;
  /** Objects without owner in a namespace, by key. */
  getNamespaceTopLevelResources(namespace: string): Map<string, ResourceNode>;
  /**
   * Visits the given objects and everything they own. The callback gets the instance name of the application an object
   * belongs to; when it returns false, the children of the object are left out.
   */
  iterateHierarchy(
    keys: Iterable<ResourceKey>,
    visit: (node: ResourceNode, instanceName: string) => boolean,
  ): void;
  /** Nodes on which the given pods run, with their capacity and how much of it is requested. */
  getHosts(pods: ReadonlySet<string>, nodeLabels: readonly string[]): HostInfo[];
  /** Writes to the cluster for an application, on behalf of a service account when one is given. */
  operations(application: Application, impersonate?: string): ClusterOperations;
}

/** The live state of all clusters. */
export interface LiveState {
  /** Waits until the objects of the cluster are known. Throws when it cannot be reached. */
  getCluster(cluster: Cluster, signal?: AbortSignal): Promise<LiveCluster>;
}

/** What the controller last found out about each application; the API server shows it to users. */
export interface AppStateCache {
  /** `undefined` when nothing is stored. */
  getManagedResources(instanceName: string): Promise<ResourceDiff[] | undefined>;
  setManagedResources(instanceName: string, resources: readonly ResourceDiff[] | undefined): Promise<void>;
  getResourcesTree(instanceName: string): Promise<ApplicationTree | undefined>;
  setResourcesTree(instanceName: string, tree: ApplicationTree | undefined): Promise<void>;
  /** Makes sure that the next values are written, since another controller may have changed them meanwhile. */
  invalidate(instanceName: string): void;
}

/** Projects as the controller sees them, with the global projects merged in. */
export interface ProjectSource {
  /** Throws NOT_FOUND for a missing project, PERMISSION_DENIED when it does not permit the application's namespace. */
  getProject(application: Application): AppProject;
}

/** What the controller counts for its metrics. */
export interface ControllerMetrics {
  /** An operation has ended. The server is empty when the cluster of the application is not known. */
  countOperation(application: Application, server: string, state: OperationState): void;
  countReconciliation(application: Application, server: string, milliseconds: number): void;
  setOrphanedResources(application: Application, count: number): void;
}
