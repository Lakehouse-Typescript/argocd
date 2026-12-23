/** Syncs applications: compares them once more and lets the sync engine apply what differs. */
import type {
  Application,
  ApplicationSource,
  AppProject,
  Cluster,
  OperationPhase,
  OperationState,
  ResourceResult,
  RevisionHistory,
  SyncOperationResult,
  SyncOperation as SyncRequest,
} from '../api/types.ts';
import {
  formatConditions,
  hasOption,
  isDeletionConfirmed,
  mergeConditions,
  optionValue,
  qualifiedName,
  sourceOf,
} from '../application/index.ts';
import { sleep, throwIfAborted } from '../async.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { customHealthChecks } from '../health/custom.ts';
import { withoutEmpty } from '../json/index.ts';
import { annotationOf, keyText, type ResourceKey } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { canSync, matchingWindows } from '../project/sync-windows.ts';
import { SyncOperation, type SyncOperationOptions } from '../sync/engine.ts';
import type { Reconciliation } from '../sync/reconcile.ts';
import type { PropagationPolicy, ResourceSyncResult, SyncState } from '../sync/types.ts';
import { type Comparison, EVALUATED_CONDITIONS, type StateComparer } from './compare.ts';
import { isDeletionHook } from './hooks.ts';
import { keepIgnoredFields } from './ignored-fields.ts';
import { impersonatedUser } from './impersonation.ts';
import { managedNamespace } from './managed-namespace.ts';
import { isSelfReferenced } from './ownership.ts';
import { checkSyncPermission } from './permission.ts';
import type { ControllerDatabase, ControllerSettings, LiveCluster, LiveState } from './ports.ts';

/** Annotation that names the client-side field manager whose fields a server-side apply takes over. */
export const MIGRATION_MANAGER_ANNOTATION = 'argocd.argoproj.io/client-side-apply-migration-manager';

const DEFAULT_HISTORY_LIMIT = 10;
/** Other controllers need a moment to react to a wave, or its resources look healthy by their old status. */
const DEFAULT_WAVE_DELAY_MS = 2000;

/** What {@link ApplicationSyncer} works with. */
export interface ApplicationSyncerOptions {
  comparer: StateComparer;
  settings: ControllerSettings;
  database: ControllerDatabase;
  liveState: LiveState;
  /** Stores the history of an application after a successful sync. */
  saveHistory: (application: Application, history: RevisionHistory[]) => Promise<void>;
  /** Pause between two waves; 2 seconds by default. */
  waveDelayMs?: number;
  logger?: Logger;
}

/** An application with the operation that runs on it. */
export interface SyncQuery {
  application: Application;
  project: AppProject;
  /** Progress so far; the phase `Terminating` ends the operation. */
  state: OperationState;
  signal?: AbortSignal | undefined;
}

/** Ends a sync early with a phase and a message. */
class SyncStopped extends Error {
  readonly phase: OperationPhase;

  constructor(phase: OperationPhase, message: string) {
    super(message);
    this.phase = phase;
  }
}

/** Runs sync operations step by step. Everything it has to remember is in the state of the operation. */
export class ApplicationSyncer {
  readonly #options: ApplicationSyncerOptions;

  constructor(options: ApplicationSyncerOptions) {
    this.#options = options;
  }

  /** Does the next step of an operation and returns its new state. Problems end up in the state too. */
  async sync(query: SyncQuery): Promise<OperationState> {
    const { application, state, signal } = query;
    const request = state.operation.sync;
    if (!request)
      return { ...state, phase: 'Error', message: 'Invalid operation request: no operation specified' };
    const syncResult = state.syncResult ?? newSyncResult(application, request);
    const blocked = this.#blockedByWindow(query);
    // Without the exception for terminations, a blocked operation could never be ended.
    if (blocked !== undefined && state.phase !== 'Terminating')
      return { ...state, syncResult, ...(state.phase === 'Running' ? { message: blocked } : {}) };

    const run = new SyncRun(this.#options, { ...query, state: { ...state, syncResult } }, request);
    try {
      return await run.step();
    } catch (error) {
      throwIfAborted(signal);
      const phase = error instanceof SyncStopped ? error.phase : 'Error';
      return { ...run.state, phase, message: errorMessage(error) };
    }
  }

  /** The reason why a sync window keeps the application from being synced now. */
  #blockedByWindow({ application, project }: SyncQuery): string | undefined {
    const message = 'Sync operation blocked by sync window';
    const operation = application.status?.operationState;
    try {
      const isAllowed = canSync(matchingWindows(project.spec.syncWindows, application), {
        isManual: operation !== undefined && !operation.operation.initiatedBy?.automated,
        startedAt: operation?.startedAt ? new Date(operation.startedAt) : undefined,
        logger: this.#options.logger ?? silentLogger,
      });
      return isAllowed ? undefined : message;
    } catch (error) {
      return `${message}: ${errorMessage(error)}`;
    }
  }
}

/** One step of a sync. */
class SyncRun {
  readonly #options: ApplicationSyncerOptions;
  readonly #query: SyncQuery;
  readonly #request: SyncRequest;
  readonly #logger: Logger;
  /** What is known so far, also after an error. */
  state: OperationState;

  constructor(options: ApplicationSyncerOptions, query: SyncQuery, request: SyncRequest) {
    this.#options = options;
    this.#query = query;
    this.#request = request;
    this.#logger = options.logger ?? silentLogger;
    this.state = query.state;
  }

  async step(): Promise<OperationState> {
    const { signal, application } = this.#query;
    const comparison = await this.#compare();
    const cluster = await this.#cluster();
    const live = await this.#options.liveState.getCluster(cluster, signal);
    const engine = new SyncOperation(this.#engineOptions(comparison, cluster, live));
    const started = performance.now();
    if (this.state.phase === 'Terminating') await engine.terminate(signal);
    else await engine.step(signal);
    this.#logger.info('sync/terminate complete', {
      application: qualifiedName(application),
      milliseconds: Math.round(performance.now() - started),
    });
    this.#take(engine.state, live);
    await this.#recordHistory(comparison);
    return this.state;
  }

  #hasOption(option: string): boolean {
    return hasOption(this.#request.syncOptions, option);
  }

  get #result(): SyncOperationResult {
    return this.state.syncResult ?? { revision: '' };
  }

  /** Compares the application at the revision of the operation, and pins that revision. */
  async #compare(): Promise<Comparison> {
    const { application, project, signal } = this.#query;
    const { source, sources = [], revision, revisions = [] } = this.#result;
    const isMultiSource = sources.length > 0;
    const comparison = await this.#options.comparer.compare({
      application,
      project,
      sources: isMultiSource ? sources : source ? [source] : [],
      revisions: isMultiSource ? revisions : [revision],
      isMultiSource,
      noRevisionCache: true,
      localManifests: this.#request.manifests,
      signal,
    });
    if (!comparison) throw new ArgoError('UNAVAILABLE', 'failed to get repo objects');
    const { syncStatus } = comparison;
    this.state = {
      ...this.state,
      syncResult: {
        ...this.#result,
        revision: syncStatus.revision ?? '',
        ...(syncStatus.revisions ? { revisions: syncStatus.revisions } : {}),
      },
    };

    const conditions = mergeConditions(
      application.status?.conditions ?? [],
      comparison.conditions,
      EVALUATED_CONDITIONS,
      '',
    );
    const shared = conditions.find(({ type }) => type === 'SharedResourceWarning');
    if (shared && this.#hasOption('FailOnSharedResource=true'))
      throw new SyncStopped('Failed', `Shared resource found: ${shared.message}`);
    const errors = conditions.filter(({ type }) => type === 'ComparisonError' || type === 'InvalidSpecError');
    if (errors.length > 0) throw new SyncStopped('Error', formatConditions(errors));
    return comparison;
  }

  async #cluster(): Promise<Cluster> {
    try {
      return await this.#options.database.getDestinationCluster(this.#query.application.spec.destination);
    } catch (error) {
      throw wrapError('Failed to get destination cluster', error);
    }
  }

  #engineOptions(comparison: Comparison, cluster: Cluster, live: LiveCluster): SyncOperationOptions {
    const { application, project, signal } = this.#query;
    const { settings, database, waveDelayMs = DEFAULT_WAVE_DELAY_MS } = this.#options;
    const { dryRun = false, prune = false, syncStrategy, resources: selected = [] } = this.#request;
    const { startedAt } = this.state;
    const { spec } = application;
    const projectClusters = (name: string) => database.getProjectClusters(name);
    return {
      cluster: live.operations(
        application,
        impersonatedUser({ settings, project, application, cluster, logger: this.#logger }),
      ),
      resources: this.#resources(comparison),
      revision: comparison.syncStatus.revision ?? '',
      namespace: spec.destination.namespace ?? '',
      state: engineState(this.state),
      startedAt: new Date(startedAt),
      dryRun,
      prune,
      force: (syncStrategy?.apply ?? syncStrategy?.hook)?.force ?? false,
      skipHooks: syncStrategy?.apply !== undefined || selected.length > 0,
      pruneLast: this.#hasOption('PruneLast=true'),
      pruneConfirmed: isDeletionConfirmed(application, startedAt),
      propagationPolicy: this.#propagationPolicy(),
      replace: this.#hasOption('Replace=true'),
      serverSideApply: this.#hasOption('ServerSideApply=true'),
      validate: !this.#hasOption('Validate=false'),
      migrateFrom:
        !this.#hasOption('ClientSideApplyMigration=false') &&
        (annotationOf(application, MIGRATION_MANAGER_ANNOTATION) || 'kubectl-client-side-apply'),
      skipDryRunOnMissingResource: this.#hasOption('SkipDryRunOnMissingResource=true'),
      healthOverride: customHealthChecks(settings.getResourceOverrides()),
      filter: (key, { target, live: liveObject }) =>
        (selected.length === 0 ||
          isDeletionHook(target, 'PostDelete') ||
          isDeletionHook(target, 'PreDelete') ||
          selected.some((item) => isSelected(item, key))) &&
        isSelfReferenced(target, liveObject, settings.getTrackingMethod(), settings.getInstallationId()),
      checkPermission: (object, { namespaced }) =>
        checkSyncPermission(project, cluster, projectClusters, object, namespaced),
      onWave: async (_phase, _wave, isLast) => {
        if (!isLast) await sleep(waveDelayMs, signal);
      },
      ...withoutEmpty<SyncOperationOptions>({
        defaultPruneOption: optionValue(this.#request.syncOptions, 'Prune'),
        modified: this.#hasOption('ApplyOutOfSyncOnly=true') ? modifiedResources(comparison) : undefined,
        prepareNamespace: this.#hasOption('CreateNamespace=true')
          ? (namespace, existing) => managedNamespace(namespace, existing, spec.syncPolicy)
          : undefined,
        logger: this.#options.logger,
      }),
    };
  }

  #resources({ reconciliation, diffOptions }: Comparison): Reconciliation {
    if (!this.#hasOption('RespectIgnoreDifferences=true')) return reconciliation;
    try {
      const targets = keepIgnoredFields(reconciliation.resources, diffOptions);
      return {
        ...reconciliation,
        resources: reconciliation.resources.map(({ live }, index) => {
          const target = targets[index];
          return { ...(target ? { target } : {}), ...(live ? { live } : {}) };
        }),
      };
    } catch (error) {
      throw wrapError('Failed to normalize target resources', error);
    }
  }

  #propagationPolicy(): PropagationPolicy {
    if (this.#hasOption('PrunePropagationPolicy=background')) return 'Background';
    if (this.#hasOption('PrunePropagationPolicy=foreground')) return 'Foreground';
    return this.#hasOption('PrunePropagationPolicy=orphan') ? 'Orphan' : 'Foreground';
  }

  /** Takes over what the engine reports. */
  #take({ phase, message, results }: SyncState, live: LiveCluster): void {
    const { syncPolicy } = this.#query.application.spec;
    const { managedNamespaceMetadata, resources: _, ...syncResult } = this.#result;
    const metadata = syncPolicy ? syncPolicy.managedNamespaceMetadata : managedNamespaceMetadata;
    this.state = {
      ...this.state,
      ...(phase ? { phase } : {}),
      message,
      syncResult: {
        ...syncResult,
        ...(results.length > 0 ? { resources: results.map((result) => resourceResult(result, live)) } : {}),
        ...(metadata ? { managedNamespaceMetadata: metadata } : {}),
      },
    };
  }

  async #recordHistory({ syncStatus }: Comparison): Promise<void> {
    const { phase, startedAt, operation } = this.state;
    const { dryRun, resources = [] } = this.#request;
    if (phase !== 'Succeeded' || dryRun || resources.length > 0) return;
    const { application } = this.#query;
    const { revision = '', revisions, comparedTo } = syncStatus;
    const history = application.status?.history ?? [];
    const entry: RevisionHistory = {
      // The original always writes one source, which is empty next to several.
      source: comparedTo?.source ?? { repoURL: '' },
      ...(comparedTo?.sources ? { sources: comparedTo.sources, revisions: revisions ?? [] } : { revision }),
      id: (history.at(-1)?.id ?? -1) + 1,
      deployedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      deployStartedAt: startedAt,
      initiatedBy: operation.initiatedBy ?? {},
    };
    const limit = application.spec.revisionHistoryLimit ?? DEFAULT_HISTORY_LIMIT;
    try {
      await this.#options.saveHistory(application, limit > 0 ? [...history, entry].slice(-limit) : []);
    } catch (error) {
      throw wrapError('failed to record sync to history', error);
    }
  }
}

/** What an operation without progress syncs: the sources it names or those of the application. */
function newSyncResult(application: Application, request: SyncRequest): SyncOperationResult {
  const { spec } = application;
  const hasOwnSources = request.source !== undefined || (request.sources?.length ?? 0) > 0;
  const source: ApplicationSource | undefined = hasOwnSources ? request.source : sourceOf(spec);
  const sources = (hasOwnSources ? request.sources : spec.sources) ?? [];
  return {
    revision: request.revision ?? '',
    ...(source ? { source } : {}),
    ...(sources.length > 0 ? { sources } : {}),
    ...(request.revisions ? { revisions: request.revisions } : {}),
  };
}

function engineState({ phase, message = '', syncResult }: OperationState): SyncState {
  const results = (syncResult?.resources ?? []).map((result, index): ResourceSyncResult => {
    const { group, kind, namespace, name, version, images = [], status = '', hookType = '' } = result;
    return {
      key: { group, kind, namespace, name },
      version,
      images,
      status,
      hookType,
      message: result.message ?? '',
      hookPhase: result.hookPhase ?? '',
      syncPhase: result.syncPhase ?? 'Sync',
      order: index + 1,
    };
  });
  return { phase, message, results };
}

function resourceResult(result: ResourceSyncResult, live: LiveCluster): ResourceResult {
  const { key, version, status, hookType, hookPhase, syncPhase, images } = result;
  return {
    ...key,
    version,
    ...withoutEmpty<ResourceResult>({
      message: explainMessage(result, live),
      syncPhase,
      images,
      status: status || undefined,
      hookType: hookType || undefined,
      hookPhase: hookPhase || undefined,
    }),
  };
}

/** Adds what a user can do about some errors of the API server. */
function explainMessage({ message, key, version }: ResourceSyncResult, live: LiveCluster): string {
  if (message.includes('the server could not find the requested resource')) {
    const kind = `${key.group}/${key.kind}`;
    const problem = (missing: string): string =>
      `The Kubernetes API could not find ${missing} for requested resource ${key.namespace}/${key.name}.`;
    const served = servedKind(key, live);
    return served
      ? `${problem(`version "${version}" of ${kind}`)} Version "${served.version}" of ${served.group}/${served.kind} is installed on the destination cluster.`
      : `${problem(kind)} Make sure the "${key.kind}" CRD is installed on the destination cluster.`;
  }
  if (message.includes('metadata.annotations: Too long: must have at most 262144 bytes')) {
    return `${message} \n -Additional Info: This error usually means that you are trying to add a large resource on client side. Consider using Server-side apply or syncing with replace enabled. Note: Syncing with Replace enabled is potentially destructive as it may cause resource deletion and re-creation.`;
  }
  return message;
}

/** Finds a kind among those that the cluster serves, in any group if need be. */
function servedKind(
  { group, kind }: ResourceKey,
  { apiVersions }: LiveCluster,
): { group: string; version: string; kind: string } | undefined {
  const served = apiVersions.flatMap((text) => {
    const parts = text.split('/');
    const last = parts.pop();
    // The core group has no name: `v1/Pod`. Entries without a kind, such as `apps/v1`, end in a version.
    if (last !== kind || parts.length === 0) return [];
    return [{ group: parts.length > 1 ? parts[0]! : '', version: parts.at(-1)!, kind }];
  });
  return served.find((candidate) => candidate.group === group) ?? served[0];
}

function modifiedResources({ managedResources }: Comparison): ReadonlyMap<string, boolean> {
  return new Map(managedResources.map((resource) => [keyText(resource), resource.diff.modified]));
}

const isSelected = (
  item: { group?: string; kind: string; name: string; namespace?: string },
  { group, kind, namespace, name }: ResourceKey,
): boolean =>
  item.name === name &&
  item.kind === kind &&
  (item.group ?? '') === group &&
  (!item.namespace || item.namespace === namespace);
