/** Types of the sync engine: what it needs from a cluster and what it reports. */
import type { HookType, OperationPhase, ResultCode, SyncPhase } from '../api/types.ts';
import type { GroupVersionKind, KubernetesObject, ResourceKey } from '../kube/types.ts';

/** How the API server serves a kind. */
export interface ApiResource {
  /** Plural name used in URLs, such as `deployments`. */
  name: string;
  namespaced: boolean;
  group: string;
  version: string;
  kind: string;
  verbs: readonly string[];
}

/** Whether a write is real, only checked by the client, or checked by the API server without storing it. */
export type DryRun = 'none' | 'client' | 'server';

/** How deletions treat the resources owned by the deleted one. */
export type PropagationPolicy = 'Foreground' | 'Background' | 'Orphan';

/** Options of {@link SyncCluster.apply}. */
export interface ApplyOptions {
  dryRun: DryRun;
  /** Delete and create again when the change cannot be applied in place. */
  force: boolean;
  /** Reject unknown fields. */
  validate: boolean;
  serverSide: boolean;
  /** Field manager of server-side applies. */
  manager: string;
  signal?: AbortSignal | undefined;
}

/**
 * The cluster operations a sync needs. Errors of the API server keep the server's message and have the codes
 * `NOT_FOUND`, `CONFLICT` and `UNAUTHENTICATED` for the statuses 404, 409 and 401.
 */
export interface SyncCluster {
  /**
   * Finds how a kind is served. Throws `NOT_FOUND` when the server does not know it, and another
   * error when it does not offer the verb.
   */
  apiResource(gvk: GroupVersionKind, verb: string, signal?: AbortSignal): Promise<ApiResource>;
  get(
    gvk: GroupVersionKind,
    name: string,
    namespace: string,
    signal?: AbortSignal,
  ): Promise<KubernetesObject>;
  /** Replaces a stored object, provided that nobody changed it since `metadata.resourceVersion`. */
  update(
    object: KubernetesObject,
    options?: { dryRun?: DryRun; signal?: AbortSignal | undefined },
  ): Promise<KubernetesObject>;
  delete(
    gvk: GroupVersionKind,
    name: string,
    namespace: string,
    options: { propagationPolicy: PropagationPolicy; signal?: AbortSignal | undefined },
  ): Promise<void>;
  /** Applies like `kubectl apply` and returns its message, such as `deployment.apps/web configured`. */
  apply(object: KubernetesObject, options: ApplyOptions): Promise<string>;
  /** Creates like `kubectl create` and returns its message. */
  create(
    object: KubernetesObject,
    options: Omit<ApplyOptions, 'force' | 'serverSide' | 'manager'>,
  ): Promise<string>;
  /** Replaces like `kubectl replace` and returns its message. */
  replace(
    object: KubernetesObject,
    options: Omit<ApplyOptions, 'validate' | 'serverSide' | 'manager'>,
  ): Promise<string>;
  /** Hands the fields owned by the client-side `from` manager over to the server-side `to` manager. */
  migrateFieldManager(
    object: KubernetesObject,
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

/** What a sync did with one resource in one phase. */
export interface ResourceSyncResult {
  key: ResourceKey;
  version: string;
  images: string[];
  /** Position in which the resource was handled, starting at 1. */
  order: number;
  /** Empty while the resource waits. */
  status: ResultCode | '';
  message: string;
  /** Empty for resources that are not hooks. */
  hookType: HookType | '';
  /** State of the hook, or of the resource while the sync waits for its health. */
  hookPhase: OperationPhase | '';
  syncPhase: SyncPhase;
}

/** Progress of a sync. */
export interface SyncState {
  phase: OperationPhase | '';
  message: string;
  results: ResourceSyncResult[];
}
