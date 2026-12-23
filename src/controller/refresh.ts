/** Compares applications with their live state when that is due, and stores what comes out. */
import type {
  Application,
  ApplicationCondition,
  ApplicationStatus,
  AppProject,
  Cluster,
  ResourceDiff,
  ResourceStatus,
} from '../api/types.ts';
import { type ApplicationClient, requestOperation } from '../application/client.ts';
import {
  hasChangedNamespaceMetadata,
  hasMultipleSources,
  instanceName,
  isExpired,
  mergeConditions,
  POST_DELETE_FINALIZER,
  PRE_DELETE_FINALIZER,
  projectOf,
  qualifiedName,
  REFRESH_ANNOTATION,
  REFRESH_TIME_ANNOTATION,
  requestedRefresh,
  sameSource,
  sameValue,
  sourceOf,
} from '../application/index.ts';
import type { ResourceStore } from '../application/store.ts';
import { timestamp } from '../duration.ts';
import { errorMessage, isArgoError, withContext } from '../errors.ts';
import { compareStrings, withoutEmpty } from '../json/index.ts';
import { createMergePatch } from '../json/patch.ts';
import { type Logger, silentLogger } from '../log.ts';
import { canSync, matchingWindows } from '../project/sync-windows.ts';
import { normalizeApplicationSpec, validatePermissions } from '../project/validate-application.ts';
import type { ApplicationWriter } from './application-writer.ts';
import { decideAutoSync, type SelfHealBackoff } from './auto-sync.ts';
import { type Comparison, EVALUATED_CONDITIONS, type StateComparer } from './compare.ts';
import type {
  AppStateCache,
  ControllerDatabase,
  ControllerSettings,
  LiveState,
  ProjectSource,
} from './ports.ts';
import { resourceDiffs } from './resource-diffs.ts';
import { resourceTree, treeSummary } from './resource-tree.ts';

/** How much a refresh does; a higher level includes the lower ones. */
export const REFRESH_LEVEL = {
  /** Only rebuilds the tree of resources. */
  tree: 0,
  /** Compares with the revision of the last comparison. */
  recent: 1,
  /** Compares with the latest revision that the repo server knows. */
  latest: 2,
  /** Resolves branches and tags once more. */
  resolve: 3,
} as const;

/** See {@link REFRESH_LEVEL}. */
export type RefreshLevel = (typeof REFRESH_LEVEL)[keyof typeof REFRESH_LEVEL];

/** Why and how an application has to be refreshed. */
export interface RefreshPlan {
  /** Generates the manifests once more. */
  isHard: boolean;
  level: RefreshLevel;
  reason: string;
}

/** Ages after which a comparison is no longer current; 0 for never. */
export interface RefreshTimeouts {
  refreshMs: number;
  hardRefreshMs: number;
}

/**
 * Finds out whether an application needs a refresh. `takeRequest` returns the level that the controller itself has
 * asked for and forgets it; it is only called when there is no other reason.
 */
export function planRefresh(
  application: Application,
  { refreshMs, hardRefreshMs }: RefreshTimeouts,
  takeRequest: () => RefreshLevel | undefined,
): RefreshPlan | undefined {
  const { spec, status } = application;
  const plan = (reason: string, level: RefreshLevel = REFRESH_LEVEL.latest, isHard = false): RefreshPlan => ({
    isHard,
    level,
    reason,
  });
  const requested = requestedRefresh(application);
  if (requested) return plan(`${requested} refresh requested`, REFRESH_LEVEL.resolve, requested === 'hard');
  const { source, sources, destination, ignoreDifferences } = status?.sync?.comparedTo ?? {};
  const isCompared = hasMultipleSources(spec)
    ? sameValue(spec.sources, sources)
    : sameSource(sourceOf(spec), source);
  if (!isCompared) return plan('the source differs', REFRESH_LEVEL.resolve);
  const since = `reconciledAt: ${status?.reconciledAt ?? 'never'}`;
  if (hardRefreshMs > 0 && isExpired(status, hardRefreshMs))
    return plan(`comparison expired, requesting hard refresh. ${since}`, REFRESH_LEVEL.latest, true);
  if (isExpired(status, refreshMs)) return plan(`comparison expired, requesting refresh. ${since}`);
  if (!sameValue(spec.destination, destination)) return plan('spec.destination differs');
  if (hasChangedNamespaceMetadata(application))
    return plan('spec.syncPolicy.managedNamespaceMetadata differs');
  if (!sameValue(spec.ignoreDifferences, ignoreDifferences)) return plan('spec.ignoreDifferences differs');
  const level = takeRequest();
  return level === undefined ? undefined : plan('controller refresh requested', level);
}

/** What {@link ApplicationRefresher} works with. */
export interface ApplicationRefresherOptions {
  client: ApplicationClient;
  store: Pick<ResourceStore<Application>, 'writeBack' | 'get'>;
  writer: ApplicationWriter;
  comparer: Pick<StateComparer, 'compare'>;
  settings: ControllerSettings;
  database: ControllerDatabase;
  liveState: LiveState;
  projects: ProjectSource;
  cache: AppStateCache;
  /** Namespace of Argo CD itself. */
  namespace: string;
  /** Pause between attempts to undo changes in the cluster. */
  selfHeal: number | SelfHealBackoff;
  /** Stores the health of each resource in the status, and not only in the cached tree. */
  persistResourceHealth?: boolean;
  /** Asks for another refresh after some milliseconds. */
  requestRefresh: (application: Application, level: RefreshLevel, afterMs: number) => void;
  /** Called with the number of resources that belong to nobody. */
  onOrphans?: (application: Application, count: number) => void;
  /** True for the instance name of an application that exists. */
  isApplication: (instanceName: string) => boolean;
  logger?: Logger;
}

/** Refreshes applications. Problems of an application end up in its conditions. */
export class ApplicationRefresher {
  readonly #options: ApplicationRefresherOptions;

  constructor(options: ApplicationRefresherOptions) {
    this.#options = options;
  }

  /** Refreshes an application. Returns the server of its cluster, if that is known. */
  async refresh(application: Application, plan: RefreshPlan, signal?: AbortSignal): Promise<string> {
    const run = new RefreshRun(this.#options, application, plan, signal);
    await run.run();
    return run.cluster?.server ?? '';
  }
}

/** One refresh. `#status` collects the new status until it is stored. */
class RefreshRun {
  readonly #options: ApplicationRefresherOptions;
  /** The application as it was at the start. */
  readonly #original: Application;
  readonly #plan: RefreshPlan;
  readonly #signal: AbortSignal | undefined;
  readonly #logger: Logger;
  readonly #startedAt = timestamp();
  #application: Application;
  #status: ApplicationStatus;
  cluster: Cluster | undefined;

  constructor(
    options: ApplicationRefresherOptions,
    application: Application,
    plan: RefreshPlan,
    signal: AbortSignal | undefined,
  ) {
    this.#options = options;
    this.#original = application;
    this.#application = application;
    this.#plan = plan;
    this.#signal = signal;
    this.#status = application.status ?? {};
    this.#logger = (options.logger ?? silentLogger).with({
      application: qualifiedName(application),
      'comparison-level': plan.level,
    });
  }

  async run(): Promise<void> {
    const { cache, namespace } = this.#options;
    const instance = instanceName(this.#original, namespace);
    this.#logger.info(`Refreshing app status (${this.#plan.reason}), level (${this.#plan.level})`);
    if (this.#plan.level === REFRESH_LEVEL.tree && (await this.#refreshTree(instance))) return;

    const project = await this.#checkSpec();
    if (!project) {
      const { sync, health } = this.#status;
      this.#update({
        sync: { ...sync, status: 'Unknown' },
        health: withoutEmpty({ ...health, status: 'Unknown', message: '' }),
      });
      await this.#save();
      await cache.setResourcesTree(instance, {});
      await cache.setManagedResources(instance, undefined);
      return;
    }
    this.cluster = await this.#findCluster();
    const comparison = await this.#compare(project);
    if (!comparison) return;
    this.#evaluate(EVALUATED_CONDITIONS, comparison.conditions);
    await this.#normalizeSpec();
    await this.#storeResources(instance, project, this.cluster, comparison);
    await this.#autoSync(project, comparison);
    this.#takeOver(comparison);
    // Without the finalizers, somebody could delete an application that looks synced before its hooks can run.
    await this.#updateFinalizers(comparison);
    await this.#save();
  }

  #update(changes: ApplicationStatus): void {
    this.#status = { ...this.#status, ...changes };
  }

  /** Replaces the conditions of some types by what was found now. */
  #evaluate(types: readonly string[], found: readonly ApplicationCondition[]): void {
    const conditions = mergeConditions(this.#status.conditions ?? [], found, types, timestamp());
    if (conditions.length > 0) this.#update({ conditions });
    else {
      const { conditions: _, ...status } = this.#status;
      this.#status = status;
    }
  }

  async #save(): Promise<void> {
    const { writer } = this.#options;
    await writer.saveStatus(this.#original, this.#status);
    await writer.consumeRequest(this.#original, REFRESH_ANNOTATION, REFRESH_TIME_ANNOTATION);
  }

  #findCluster(): Promise<Cluster> {
    return this.#options.database.getDestinationCluster(this.#application.spec.destination);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Tree

  /** Rebuilds the tree from the resources of the last comparison. Returns false when a comparison is needed. */
  async #refreshTree(instance: string): Promise<boolean> {
    const { cache, database, projects } = this.#options;
    let cluster: Cluster;
    try {
      cluster = await database.getDestinationCluster(this.#original.spec.destination);
    } catch {
      return false; // The comparison reports the problem.
    }
    this.cluster = cluster;
    const resources = await cache.getManagedResources(instance).catch(() => undefined);
    if (!resources) {
      this.#logger.warn('No cached managed resources for the tree, falling back to a full reconciliation');
      return false;
    }
    try {
      const project = projects.getProject(this.#original);
      await this.#storeTree(instance, project, cluster, resources);
    } catch (error) {
      this.#logger.error(`Failed to build the resource tree: ${errorMessage(error)}`);
    }
    await this.#save();
    return true;
  }

  async #storeTree(
    instance: string,
    project: AppProject,
    cluster: Cluster,
    resources: readonly ResourceDiff[],
  ): Promise<void> {
    const { cache, database, liveState, settings, isApplication, onOrphans } = this.#options;
    const { tree, conditions } = resourceTree({
      application: this.#application,
      project,
      cluster,
      live: await liveState.getCluster(cluster, this.#signal),
      resources,
      projectClusters: (name) => database.getProjectClusters(name),
      isApplication,
      nodeLabels: settings.getAllowedNodeLabels(),
    });
    onOrphans?.(this.#application, tree.orphanedNodes.length);
    this.#evaluate(['OrphanedResourceWarning'], conditions);
    await cache.setResourcesTree(instance, tree);
    this.#update({ summary: treeSummary(tree, this.#application) });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Comparison

  /** Validates the application. Returns its project, or `undefined` when there are problems. */
  async #checkSpec(): Promise<AppProject | undefined> {
    const { database, projects } = this.#options;
    let project: AppProject | undefined;
    let problems: ApplicationCondition[];
    try {
      project = projects.getProject(this.#application);
      problems = validatePermissions(this.#application.spec, project, database);
    } catch (error) {
      const isMissing = !project && isArgoError(error, 'NOT_FOUND');
      problems = [
        isMissing
          ? {
              type: 'InvalidSpecError',
              message: `Application referencing project ${projectOf(this.#application)} which does not exist`,
            }
          : { type: 'UnknownError', message: errorMessage(error) },
      ];
    }
    this.#evaluate(['InvalidSpecError', 'UnknownError'], problems);
    return problems.length > 0 ? undefined : project;
  }

  async #compare(project: AppProject): Promise<Comparison | undefined> {
    const { spec } = this.#application;
    const { level, isHard } = this.#plan;
    const isMultiSource = hasMultipleSources(spec);
    const sources = isMultiSource ? (spec.sources ?? []) : [sourceOf(spec)];
    let revisions = sources.map(({ targetRevision = '' }) => targetRevision);
    if (level === REFRESH_LEVEL.recent) {
      const { revision = '', revisions: known = [] } = this.#status.sync ?? {};
      revisions = isMultiSource ? known : [revision];
    }
    return this.#options.comparer.compare({
      application: { ...this.#application, status: this.#status },
      project,
      sources,
      revisions,
      isMultiSource,
      noCache: isHard,
      noRevisionCache: level === REFRESH_LEVEL.resolve,
      localManifests: this.#status.operationState?.operation.sync?.manifests,
      signal: this.#signal,
    });
  }

  /** Stores the spec in the form that all applications have, if it differs. */
  async #normalizeSpec(): Promise<void> {
    const { spec } = this.#application;
    const normalized = normalizeApplicationSpec(spec);
    this.#application = { ...this.#application, spec: normalized };
    const patch = createMergePatch({ spec }, { spec: normalized });
    if (Object.keys(patch).length === 0) return;
    try {
      await this.#options.writer.patch(this.#original, 'merge', patch);
      this.#logger.info('Normalized app spec');
    } catch (error) {
      this.#logger.error(`Error persisting normalized application spec: ${errorMessage(error)}`);
    }
  }

  async #storeResources(
    instance: string,
    project: AppProject,
    cluster: Cluster,
    comparison: Comparison,
  ): Promise<void> {
    const { cache, settings } = this.#options;
    try {
      const resources = await withContext(
        'error getting managed resources',
        resourceDiffs(comparison, settings.getSensitiveAnnotations()),
      );
      await this.#storeTree(instance, project, cluster, resources);
      await cache.setManagedResources(instance, resources);
    } catch (error) {
      this.#logger.error(`Failed to cache app resources: ${errorMessage(error)}`);
    }
  }

  /** Copies the outcome of the comparison into the status. */
  #takeOver(comparison: Comparison): void {
    const { namespace, persistResourceHealth = false } = this.#options;
    const { syncStatus, health, resources, sourceTypes } = comparison;
    const isMultiSource = hasMultipleSources(this.#application.spec);
    const {
      sourceType: _type,
      sourceTypes: _types,
      resourceHealthSource: _source,
      resources: _resources,
      ...status
    } = this.#status;
    const sorted = [...resources].sort((a, b) => compareStrings(resourceName(a), resourceName(b)));
    const isDue = !status.reconciledAt || this.#plan.level >= REFRESH_LEVEL.latest;
    this.#status = {
      ...status,
      ...(isDue ? { reconciledAt: this.#startedAt } : {}),
      sync: syncStatus,
      health,
      ...withoutEmpty<ApplicationStatus>({
        resources: persistResourceHealth ? sorted : sorted.map(({ health: _, ...resource }) => resource),
        sourceType: isMultiSource ? undefined : (sourceTypes[0] as ApplicationStatus['sourceType']),
        sourceTypes: isMultiSource ? (sourceTypes as ApplicationStatus['sourceTypes']) : undefined,
        resourceHealthSource: persistResourceHealth ? undefined : 'appTree',
      }),
      controllerNamespace: namespace,
    };
  }

  async #updateFinalizers({ hasPreDeleteHooks, hasPostDeleteHooks }: Comparison): Promise<void> {
    const { finalizers = [], deletionTimestamp } = this.#application.metadata;
    if (deletionTimestamp) return;
    const wanted = new Set(finalizers);
    for (const [finalizer, isWanted] of [
      [PRE_DELETE_FINALIZER, hasPreDeleteHooks],
      [POST_DELETE_FINALIZER, hasPostDeleteHooks],
    ] as const) {
      for (const name of [finalizer, `${finalizer}/cleanup`]) {
        if (isWanted) wanted.add(name);
        else wanted.delete(name);
      }
    }
    if (wanted.size === finalizers.length && finalizers.every((name) => wanted.has(name))) return;
    try {
      await this.#options.writer.patch(this.#original, 'merge', { metadata: { finalizers: [...wanted] } });
    } catch (error) {
      this.#logger.error(`Failed to update deletion finalizers: ${errorMessage(error)}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Automated sync

  async #autoSync(project: AppProject, comparison: Comparison): Promise<void> {
    if (!this.#isSyncAllowed(project)) {
      this.#logger.info('Sync prevented by sync window');
      return;
    }
    const problem = await this.#startSync(comparison);
    const conditions = problem === undefined ? [] : [{ type: 'SyncError', message: problem }];
    this.#evaluate(['SyncError'], conditions);
  }

  #isSyncAllowed({ spec }: AppProject): boolean {
    try {
      return canSync(matchingWindows(spec.syncWindows, this.#application), { isManual: false });
    } catch (error) {
      this.#logger.warn(errorMessage(error));
      return false;
    }
  }

  /** Starts a sync if one is due. Returns what the user should know about. */
  async #startSync({ syncStatus, resources, mayHaveChanges }: Comparison): Promise<string | undefined> {
    const { client, store, writer, selfHeal, requestRefresh } = this.#options;
    const application = { ...this.#application, status: this.#status };
    const decision = decideAutoSync({ application, syncStatus, resources, mayHaveChanges, selfHeal });
    if (decision.action === 'warn') {
      this.#logger.warn(decision.message);
      return decision.message;
    }
    if (decision.action !== 'sync') {
      this.#logger.info(`Skipping auto-sync: ${decision.reason}`);
      if (decision.action === 'wait')
        requestRefresh(this.#original, REFRESH_LEVEL.latest, decision.milliseconds);
      return undefined;
    }
    const { namespace = '', name = '' } = this.#original.metadata;
    try {
      store.writeBack(await requestOperation(client, { namespace, name }, decision.operation, this.#signal));
    } catch (error) {
      this.#logger.warn(`Failed to initiate auto-sync: ${errorMessage(error)}`);
      // The store did not know yet that the application is busy.
      return isArgoError(error, 'FAILED_PRECONDITION') ? undefined : errorMessage(error);
    }
    const message = `Initiated automated sync to '${decision.revisions.join(', ')}'`;
    writer.recordEvent(this.#original, { type: 'Normal', reason: 'OperationStarted', message });
    this.#logger.info(message);
    return undefined;
  }
}

const resourceName = ({ group = '', kind = '', namespace = '', name = '' }: ResourceStatus): string =>
  [group, kind, namespace, name].join('/');
