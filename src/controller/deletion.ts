/** Deletes what an application has deployed, before the application itself goes. */
import type { Application, AppProject, Cluster } from '../api/types.ts';
import type { ApplicationClient } from '../application/client.ts';
import {
  cascadingFinalizer,
  hasFinalizer,
  instanceName,
  isDeletionConfirmed,
  optionValue,
  POST_DELETE_FINALIZER,
  PRE_DELETE_FINALIZER,
  qualifiedName,
  RESOURCE_FINALIZERS,
  sourcesOf,
} from '../application/index.ts';
import { mapConcurrent } from '../async.ts';
import { hasReason } from '../cluster/api-error.ts';
import { ArgoError, errorMessage, isArgoError, withContext, wrapError } from '../errors.ts';
import { customHealthChecks } from '../health/custom.ts';
import { isWorseHealth, resourceHealth } from '../health/index.ts';
import {
  gvkOf,
  isCrd,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  resourceKeyOf,
  withNamespace,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isLiveResourcePermitted } from '../project/permissions.ts';
import { annotationValues, hookDeletePolicies, syncOptionValue, syncWave } from '../sync/annotations.ts';
import type { PropagationPolicy } from '../sync/types.ts';
import { getAppName, setAppInstance, type TrackingOptions } from '../tracking/index.ts';
import { type DeletionHookType, isDeletionHook } from './hooks.ts';
import { impersonatedUser } from './impersonation.ts';
import type { ManifestLoader } from './manifests.ts';
import { identityOf, isApplicationItself } from './ownership.ts';
import { checkSyncPermission } from './permission.ts';
import type {
  AppStateCache,
  ClusterOperations,
  ControllerDatabase,
  ControllerSettings,
  LiveCluster,
  LiveState,
} from './ports.ts';

/** Deletions that run at the same time for one application. */
const CONCURRENT_DELETIONS = 50;

/** What {@link ApplicationDeleter} works with. */
export interface ApplicationDeleterOptions {
  client: Pick<ApplicationClient, 'patch'>;
  settings: ControllerSettings;
  database: ControllerDatabase;
  liveState: LiveState;
  manifests: Pick<ManifestLoader, 'load'>;
  cache: AppStateCache;
  /** Namespace of Argo CD itself. */
  namespace: string;
  logger?: Logger;
}

/** An application that is being deleted, as the API server has it now. */
export interface DeletionQuery {
  application: Application;
  project: AppProject;
  signal?: AbortSignal | undefined;
}

/**
 * Deletes the resources of applications step by step. What is left to do stands in the finalizers of the application:
 * hooks before the deletion, the resources, hooks after the deletion, and the cleanup of these hooks.
 */
export class ApplicationDeleter {
  readonly #options: ApplicationDeleterOptions;

  constructor(options: ApplicationDeleterOptions) {
    this.#options = options;
  }

  /** Does the next step. Returns true when nothing is left to do for Argo CD. */
  async step(query: DeletionQuery): Promise<boolean> {
    const { database, namespace, cache, client, logger = silentLogger } = this.#options;
    const { application, signal } = query;
    let cluster: Cluster;
    try {
      cluster = await database.getDestinationCluster(application.spec.destination);
    } catch (error) {
      // Nothing can be deleted in a cluster that is gone. Other failures may pass.
      if (!isArgoError(error, 'NOT_FOUND', 'INVALID_ARGUMENT')) throw error;
      logger.warn(`Unable to get destination cluster: ${errorMessage(error)}`);
      const finalizers = withoutFinalizers(
        application,
        (name) =>
          RESOURCE_FINALIZERS.includes(name) ||
          name.startsWith(PRE_DELETE_FINALIZER) ||
          name.startsWith(POST_DELETE_FINALIZER),
      );
      await saveFinalizers(client, application, finalizers, signal);
      return false;
    }
    if (await new DeletionRun(this.#options, query, cluster).step()) return false;
    const instance = instanceName(application, namespace);
    await cache.setManagedResources(instance, undefined);
    await cache.setResourcesTree(instance, undefined);
    return true;
  }
}

const withoutFinalizers = (application: Application, isObsolete: (name: string) => boolean): string[] =>
  (application.metadata.finalizers ?? []).filter((name) => !isObsolete(name));

const saveFinalizers = (
  client: Pick<ApplicationClient, 'patch'>,
  { metadata }: Application,
  finalizers: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Application> =>
  client.patch(metadata.namespace ?? '', metadata.name ?? '', 'merge', { metadata: { finalizers } }, signal);

/** One step of a deletion in a known cluster. */
class DeletionRun {
  readonly #options: ApplicationDeleterOptions;
  readonly #query: DeletionQuery;
  readonly #cluster: Cluster;
  readonly #operations: (live: LiveCluster) => ClusterOperations;
  readonly #logger: Logger;
  #application: Application;

  constructor(options: ApplicationDeleterOptions, query: DeletionQuery, cluster: Cluster) {
    const { settings, logger = silentLogger } = options;
    this.#options = options;
    this.#query = query;
    this.#cluster = cluster;
    this.#application = query.application;
    this.#logger = logger.with({ application: qualifiedName(query.application) });
    try {
      const { project, application } = query;
      // An application without an account could never be deleted.
      const canEnforce = false;
      const user = impersonatedUser({
        settings,
        project,
        application,
        cluster,
        canEnforce,
        logger: this.#logger,
      });
      this.#operations = (live) => live.operations(application, user);
    } catch (error) {
      throw wrapError('cannot apply impersonation', error);
    }
  }

  /** Returns false when there was nothing to do. */
  async step(): Promise<boolean> {
    if (hasFinalizer(this.#application, PRE_DELETE_FINALIZER)) {
      if (!(await withContext('error executing pre-delete hooks', this.#runHooks('PreDelete')))) return true;
      await withContext(
        'error updating pre-delete finalizers',
        this.#removeFinalizers((name) => name === PRE_DELETE_FINALIZER),
      );
    }
    const cascading = cascadingFinalizer(this.#application);
    if (cascading !== undefined) {
      const policy = cascading.endsWith('/background') ? 'Background' : 'Foreground';
      if (await this.#deleteResources(policy))
        await this.#removeFinalizers((name) => RESOURCE_FINALIZERS.includes(name));
      return true;
    }
    const steps: [finalizer: string, work: () => Promise<boolean>][] = [
      [POST_DELETE_FINALIZER, () => this.#runHooks('PostDelete')],
      [`${PRE_DELETE_FINALIZER}/cleanup`, () => this.#cleanUpHooks('PreDelete')],
      [`${POST_DELETE_FINALIZER}/cleanup`, () => this.#cleanUpHooks('PostDelete')],
    ];
    const next = steps.find(([finalizer]) => hasFinalizer(this.#application, finalizer));
    if (!next) return false;
    const [finalizer, work] = next;
    if (await work()) await this.#removeFinalizers((name) => name === finalizer);
    return true;
  }

  async #removeFinalizers(isObsolete: (name: string) => boolean): Promise<void> {
    const finalizers = withoutFinalizers(this.#application, isObsolete);
    await saveFinalizers(this.#options.client, this.#application, finalizers, this.#query.signal);
    const { metadata } = this.#application;
    this.#application = { ...this.#application, metadata: { ...metadata, finalizers } };
  }

  readonly #projectClusters = (name: string): readonly Cluster[] =>
    this.#options.database.getProjectClusters(name);

  /** The live objects of the application, without those that its project does not allow it to touch. */
  async #liveObjects(): Promise<{ live: LiveCluster; objects: Map<string, KubernetesObject> }> {
    const { signal, project } = this.#query;
    const live = await this.#options.liveState.getCluster(this.#cluster, signal);
    const objects = await live.getManagedLiveObjects(this.#application, []);
    for (const [key, object] of objects) {
      if (!isLiveResourcePermitted(project, object, this.#cluster, this.#projectClusters))
        objects.delete(key);
    }
    return { live, objects };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Resources

  /** Deletes the resources of the last wave. Returns true when no resource is left. */
  async #deleteResources(propagationPolicy: PropagationPolicy): Promise<boolean> {
    const { signal } = this.#query;
    const { live, objects } = await this.#liveObjects();
    const obsolete = [...objects.values()].filter(this.#isDeletable);
    const isWaiting =
      [...objects.values()].some(isBeingDeleted) || obsolete.some((object) => !this.#isConfirmed(object));
    if (isWaiting) {
      this.#logger.info(`${objects.size} objects remaining for deletion`);
      return false;
    }

    const lastWave = obsolete.reduce((wave, object) => Math.max(wave, syncWave(object)), -Infinity);
    const operations = this.#operations(live);
    this.#logger.info(`Deleting application's resources with ${propagationPolicy} propagation policy`);
    await mapConcurrent(
      obsolete.filter((object) => syncWave(object) === lastWave),
      CONCURRENT_DELETIONS,
      (object) => deleteObject(operations, object, propagationPolicy, signal),
    );
    const { objects: remaining } = await this.#liveObjects();
    const count = [...remaining.values()].filter(this.#isDeletable).length;
    if (count > 0) this.#logger.info(`${count} objects remaining for deletion`);
    else this.#logger.info(`Successfully deleted ${obsolete.length} resources`);
    return count === 0;
  }

  readonly #isDeletable = (object: KubernetesObject): boolean => {
    const { syncPolicy } = this.#application.spec;
    const option = syncOptionValue(object, 'Delete') ?? optionValue(syncPolicy?.syncOptions, 'Delete');
    return (
      option !== 'false' &&
      !isCrd(object) &&
      !isApplicationItself(this.#application, identityOf(object)) &&
      !annotationValues(object, 'helm.sh/resource-policy').includes('keep')
    );
  };

  /** False for a resource that waits for the approval of a user. */
  #isConfirmed(object: KubernetesObject): boolean {
    const { metadata, status } = this.#application;
    const key = keyText(resourceKeyOf(object));
    const needsApproval = status?.resources?.some(
      ({ group = '', kind = '', namespace = '', name = '', requiresDeletionConfirmation }) =>
        requiresDeletionConfirmation && keyText({ group, kind, namespace, name }) === key,
    );
    if (!needsApproval || isDeletionConfirmed(this.#application, metadata.deletionTimestamp ?? ''))
      return true;
    this.#logger.info(`Resource ${key} requires manual confirmation to delete`);
    return false;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Hooks

  /** Creates the hooks of one type and checks on them. Returns true when all are done. */
  async #runHooks(type: DeletionHookType): Promise<boolean> {
    const { signal } = this.#query;
    const { live, objects } = await this.#liveObjects();
    const running = new Map([...objects].filter(([, object]) => isDeletionHook(object, type)));
    const operations = this.#operations(live);
    let pending = 0;
    for (const hook of await this.#missingHooks(type, live, running)) {
      const found = await this.#createHook(type, hook, operations);
      if (found === undefined) pending++;
      else if (this.#isOwnHook(type, found)) running.set(keyText(resourceKeyOf(found)), found);
      // Nobody will ever run an object of somebody else as this hook, so waiting for it would never end.
      else
        this.#logger.warn(`${describe(hook)} exists but is not a ${type} hook of this application, skipping`);
    }
    if (pending > 0) {
      this.#logger.info(`Waiting for ${pending} ${type} hooks to be observed`);
      return false;
    }

    const states = [...running.values()].map((hook) => ({ hook, status: this.#healthOf(hook) }));
    const failed = states.filter(({ status }) => status === 'Degraded').map(({ hook }) => hook);
    if (failed.length > 0) {
      // Without the old ones, the next attempt can create hooks from corrected manifests.
      for (const hook of failed) {
        await deleteObject(operations, hook, 'Foreground', signal).catch((error) =>
          this.#logger.warn(`Failed to delete failed hook ${describe(hook)}: ${errorMessage(error)}`),
        );
      }
      const names = failed.map((hook) => `${namespaceOf(hook)}/${nameOf(hook)}`);
      throw new ArgoError('SYNC_FAILED', `${type} hook(s) failed: ${names.join(', ')}`);
    }
    return states.every(({ status }) => status !== 'Progressing');
  }

  /** The hooks from the sources that are not in the cluster yet. */
  async #missingHooks(
    type: DeletionHookType,
    live: LiveCluster,
    running: ReadonlyMap<string, KubernetesObject>,
  ): Promise<KubernetesObject[]> {
    const { project, signal } = this.#query;
    const { spec } = this.#application;
    const sources = sourcesOf(spec);
    const { objects } = await this.#options.manifests.load({
      application: this.#application,
      project,
      sources,
      revisions: sources.map(({ targetRevision = '' }) => targetRevision),
      signal,
    });
    const missing = new Map<string, KubernetesObject>();
    for (const object of objects) {
      if (!isDeletionHook(object, type)) continue;
      const { group, kind } = gvkOf(object);
      // The namespace of the object does not tell the scope: a cluster-wide hook could name one to get past the rules
      // of the project for such resources.
      const isNamespaced = live.isNamespaced(group, kind);
      if (isNamespaced === undefined)
        throw new ArgoError('NOT_FOUND', `failed to determine scope of ${type} hook ${describe(object)}`);
      const hook =
        isNamespaced && namespaceOf(object) === ''
          ? withNamespace(object, spec.destination.namespace ?? '')
          : object;
      const key = keyText(resourceKeyOf(hook));
      if (running.has(key)) continue;
      try {
        checkSyncPermission(project, this.#cluster, this.#projectClusters, hook, isNamespaced);
      } catch (error) {
        throw wrapError(`${type} hook ${describe(hook)} is not permitted`, error);
      }
      missing.set(key, hook);
    }
    return [...missing.values()];
  }

  /** Creates a hook. Returns the object that has its name already, if there is one. */
  async #createHook(
    type: DeletionHookType,
    hook: KubernetesObject,
    operations: ClusterOperations,
  ): Promise<KubernetesObject | undefined> {
    const { signal } = this.#query;
    const tracked = setAppInstance(hook, this.#tracking);
    this.#logger.info(`Creating ${type} hook resource: ${describe(hook)}`);
    try {
      await operations.createObject(tracked, signal);
      return undefined;
    } catch (error) {
      if (!hasReason(error, 'AlreadyExists')) throw error;
    }
    // The cache has not seen the object yet, or never will.
    try {
      return await operations.get(gvkOf(tracked), nameOf(tracked), namespaceOf(tracked), signal);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return undefined;
      throw wrapError(`failed to get existing ${type} hook ${describe(hook)}`, error);
    }
  }

  get #tracking(): TrackingOptions {
    const { settings, namespace } = this.#options;
    return {
      labelKey: settings.getAppInstanceLabelKey(),
      appName: instanceName(this.#application, namespace),
      namespace: this.#application.spec.destination.namespace ?? '',
      trackingMethod: settings.getTrackingMethod(),
      installationId: settings.getInstallationId(),
    };
  }

  #isOwnHook(type: DeletionHookType, object: KubernetesObject): boolean {
    const { labelKey, trackingMethod, installationId, appName } = this.#tracking;
    return (
      isDeletionHook(object, type) &&
      getAppName(object, labelKey, trackingMethod, installationId ?? '') === appName
    );
  }

  /** Objects without a health check count as healthy. */
  #healthOf(hook: KubernetesObject): string {
    const checks = customHealthChecks(this.#options.settings.getResourceOverrides());
    return resourceHealth(hook, checks)?.status ?? 'Healthy';
  }

  /** Deletes the hooks of one type as their delete policies say. Returns true when there is nothing left to delete. */
  async #cleanUpHooks(type: DeletionHookType): Promise<boolean> {
    const { live, objects } = await this.#liveObjects();
    const hooks = [...objects.values()].filter((object) => isDeletionHook(object, type));
    const worst = hooks
      .map((hook) => this.#healthOf(hook))
      .reduce((health, next) => (isWorseHealth(health, next) ? next : health), 'Healthy');
    const obsolete = hooks.filter((hook) => {
      const policies = hookDeletePolicies(hook);
      return (
        policies.length === 0 ||
        (worst === 'Degraded' && policies.includes('HookFailed')) ||
        (worst === 'Healthy' && policies.includes('HookSucceeded'))
      );
    });
    for (const hook of obsolete.filter((object) => !isBeingDeleted(object)))
      await deleteObject(this.#operations(live), hook, 'Foreground', this.#query.signal);
    return obsolete.length === 0;
  }
}

const describe = (object: KubernetesObject): string => keyText(resourceKeyOf(object));

const isBeingDeleted = (object: KubernetesObject): boolean =>
  object.metadata?.deletionTimestamp !== undefined;

/** Deletes an object. One that is gone already is fine. */
async function deleteObject(
  operations: ClusterOperations,
  object: KubernetesObject,
  propagationPolicy: PropagationPolicy,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await operations.delete(gvkOf(object), nameOf(object), namespaceOf(object), {
      propagationPolicy,
      signal,
    });
  } catch (error) {
    if (!isArgoError(error, 'NOT_FOUND')) throw error;
  }
}
