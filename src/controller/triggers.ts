/** Decides what the controller has to do when applications, projects or live objects change. */
import type { Application, AppProject } from '../api/types.ts';
import { instanceName, qualifiedName, sameValue } from '../application/index.ts';
import { type ResourceStore, type StoreChange, storeKey } from '../application/store.ts';
import type { ObjectReference } from '../cluster/resource.ts';
import { errorMessage } from '../errors.ts';
import { matchInList } from '../glob/index.ts';
import { parseApiVersion } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { getDestinationServer } from '../project/destinations.ts';
import { isAutoSyncEnabled } from './auto-sync.ts';
import { isApplicationItself } from './ownership.ts';
import type { AppStateCache, ControllerDatabase, ProjectSource } from './ports.ts';
import { needsOperation, type Scheduler } from './reconciler.ts';
import { REFRESH_LEVEL } from './refresh.ts';
import type { ClusterSharding } from './sharding.ts';
import { isReconcileSkipped } from './skip.ts';

/** Pause before an operation goes on because one of its resources has changed. */
const OPERATION_DELAY_MS = 5000;

/** What {@link ControllerTriggers} works with. */
export interface ControllerTriggersOptions {
  applications: ResourceStore<Application>;
  projectSource: ProjectSource;
  database: Pick<ControllerDatabase, 'getCluster' | 'getClusterServersByName'>;
  sharding: ClusterSharding;
  scheduler: Scheduler;
  cache: Pick<AppStateCache, 'invalidate'>;
  /** Namespace of Argo CD itself. */
  namespace: string;
  /** Other namespaces with applications; patterns are allowed. */
  applicationNamespaces?: readonly string[];
  /** Upper limit of the random delay of refreshes that are only due because time has passed. */
  jitterMs?: number;
  logger?: Logger;
}

/** Turns changes into work for the {@link Scheduler}. */
export class ControllerTriggers {
  readonly #options: ControllerTriggersOptions;
  readonly #logger: Logger;
  /** Keys of applications by the namespace they deploy to. */
  readonly #byDestination = new Map<string, Set<string>>();

  constructor(options: ControllerTriggersOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Whether applications may live in a namespace. */
  isNamespaceAllowed = (name: string): boolean => {
    const { namespace, applicationNamespaces = [] } = this.#options;
    return name === namespace || matchInList(applicationNamespaces, name, 'regexp', this.#logger);
  };

  /** True for applications that this controller looks after. */
  canProcess(application: Application): boolean {
    const { database, sharding } = this.#options;
    if (!this.isNamespaceAllowed(application.metadata.namespace ?? '')) return false;
    if (isReconcileSkipped(application)) return false;
    try {
      const server = getDestinationServer(application.spec.destination, database);
      return sharding.isManagedServer(server) ?? sharding.isManaged(database.getCluster(server));
    } catch {
      return sharding.isManaged(undefined);
    }
  }

  /** Handles a change of an application that the API server has reported. */
  onApplicationChange({ before, after }: StoreChange<Application>): void {
    const { sharding } = this.#options;
    this.#index(before, after);
    if (after) {
      if (!this.canProcess(after)) return;
      this.#onSaved(before, after);
      sharding.setApplication(after);
    } else if (before && this.canProcess(before)) {
      sharding.deleteApplication(before);
    }
  }

  #index(before: Application | undefined, after: Application | undefined): void {
    const oldNamespace = before?.spec.destination.namespace;
    const newNamespace = after?.spec.destination.namespace;
    if (oldNamespace === newNamespace) return;
    if (before && oldNamespace) this.#byDestination.get(oldNamespace)?.delete(storeKey(before));
    if (!after || !newNamespace) return;
    let keys = this.#byDestination.get(newNamespace);
    if (!keys) this.#byDestination.set(newNamespace, (keys = new Set()));
    keys.add(storeKey(after));
  }

  #onSaved(before: Application | undefined, after: Application): void {
    const { scheduler, namespace, cache } = this.#options;
    const key = storeKey(after);
    if (!before) {
      cache.invalidate(instanceName(after, namespace));
      scheduler.requestRefresh(key);
      // The original only goes on with the operations of a stopped controller at the next resync.
      if (needsOperation(after)) scheduler.enqueueOperation(key);
      return;
    }
    // Another controller may have looked after the application until now.
    const hasMoved =
      !sameValue(before.spec.destination, after.spec.destination) ||
      isReconcileSkipped(before) !== isReconcileSkipped(after);
    if (hasMoved && !this.canProcess(before)) cache.invalidate(instanceName(after, namespace));
    const isEnabled = isAutoSyncNewlyEnabled(before, after);
    if (isEnabled) this.#logger.info('Enabled automated sync', { application: qualifiedName(after) });
    scheduler.requestRefresh(key, isEnabled ? REFRESH_LEVEL.latest : undefined);
    if (needsOperation(after)) scheduler.enqueueOperation(key);
  }

  /** Handles a change of a project that the API server has reported. */
  onProjectChange({ before, after }: StoreChange<AppProject>): void {
    const project = after ?? before;
    if (project) this.#options.scheduler.enqueueProject(storeKey(project));
  }

  /**
   * Handles a change of a live object. `owners` has the instance names of the applications it belongs to, with true
   * for those that deploy the object itself.
   */
  onObjectChange(owners: ReadonlyMap<string, boolean>, reference: ObjectReference): void {
    if (owners.size > 0) {
      for (const [instance, isDeployed] of owners)
        this.#refreshOwner(this.keyOf(instance), isDeployed, reference);
      return;
    }
    // It may be an orphan that another application warns about.
    for (const key of this.#byDestination.get(reference.namespace) ?? [])
      if (this.#watchesOrphans(key)) this.#refreshOwner(key, true, reference);
  }

  /** The key of the application with an instance name such as `web` or `team_web`. */
  keyOf(instance: string): string {
    if (instance.includes('/')) return instance;
    if (instance.includes('_')) return instance.replaceAll('_', '/');
    return `${this.#options.namespace}/${instance}`;
  }

  #watchesOrphans(key: string): boolean {
    const { applications, projectSource } = this.#options;
    const application = applications.get(key);
    if (!application || !this.isNamespaceAllowed(application.metadata.namespace ?? '')) return false;
    try {
      return projectSource.getProject(application).spec.orphanedResources !== undefined;
    } catch {
      return false;
    }
  }

  #refreshOwner(key: string, isDeployed: boolean, reference: ObjectReference): void {
    const { applications, projectSource, scheduler } = this.#options;
    const application = applications.get(key);
    if (!application || !this.canProcess(application)) return;
    const { apiVersion, kind, namespace, name, uid } = reference;
    const { group } = parseApiVersion(apiVersion);
    // An application that manages itself would be refreshed because of its own status.
    if (isApplicationItself(application, { group, kind, namespace, name, uid })) return;
    const logger = this.#logger.with({ application: qualifiedName(application) });
    try {
      projectSource.getProject(application);
    } catch (error) {
      logger.error(`Unable to determine project for app: ${errorMessage(error)}`);
      return;
    }
    const level = isDeployed ? REFRESH_LEVEL.recent : REFRESH_LEVEL.tree;
    logger[isDeployed ? 'info' : 'debug']('Requesting app refresh caused by object update', {
      'comparison-level': level,
      'api-version': apiVersion,
      kind,
      namespace: namespace || '(cluster-scoped)',
      name,
    });
    scheduler.requestRefresh(key, level);
    if (isDeployed && needsOperation(application)) scheduler.enqueueOperation(key, OPERATION_DELAY_MS);
  }

  /** Looks at all applications and projects once more, in case that time has passed or a change was missed. */
  resync(projects: Iterable<AppProject> = []): void {
    const { applications, scheduler, jitterMs = 0 } = this.#options;
    for (const application of applications.values()) {
      if (!this.canProcess(application)) continue;
      const key = storeKey(application);
      scheduler.requestRefresh(key, undefined, Math.random() * jitterMs);
      if (needsOperation(application)) scheduler.enqueueOperation(key);
    }
    for (const project of projects) scheduler.enqueueProject(storeKey(project));
  }

  /** Takes over all applications of this controller after its shard has changed. */
  onShardChange(): void {
    const { applications, scheduler, cache, namespace } = this.#options;
    for (const application of applications.values()) {
      if (!this.canProcess(application)) continue;
      const key = storeKey(application);
      cache.invalidate(instanceName(application, namespace));
      scheduler.requestRefresh(key);
      if (needsOperation(application)) scheduler.enqueueOperation(key);
    }
  }
}

/** True when automated syncs, or the undoing of changes in the cluster, were turned on. */
function isAutoSyncNewlyEnabled(before: Application, after: Application): boolean {
  const isSelfHealing = (application: Application): boolean =>
    isAutoSyncEnabled(application) && application.spec.syncPolicy?.automated?.selfHeal === true;
  return (
    (!isAutoSyncEnabled(before) && isAutoSyncEnabled(after)) ||
    (!isSelfHealing(before) && isSelfHealing(after))
  );
}
