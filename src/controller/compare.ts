/** Compares what an application wants with what is live, and derives its sync status and health. */
import type {
  Application,
  ApplicationCondition,
  ApplicationConditionType,
  ApplicationSource,
  AppProject,
  Cluster,
  HealthStatusCode,
  ResourceDiff,
  ResourceStatus,
  SyncStatus,
  SyncStatusCode,
} from '../api/types.ts';
import {
  COMPARE_OPTIONS_ANNOTATION,
  comparedTo,
  hasChangedNamespaceMetadata,
  hasOption,
  instanceName,
  isChartSource,
  isExpired,
  isOciSource,
  isRefSource,
  optionValue,
  qualifiedName,
  requestedRefresh,
  sameValue,
  syncedRevisions,
} from '../application/index.ts';
import { throwIfAborted } from '../async.ts';
import type { ServerSideDryRun } from '../diff/server-side.ts';
import { errorMessage, wrapError } from '../errors.ts';
import { hasIntegrityCriteria } from '../git/source-integrity.ts';
import { customHealthChecks } from '../health/custom.ts';
import { stringifyJson, withoutEmpty } from '../json/index.ts';
import { parseSelector } from '../kube/selector.ts';
import {
  gvkOf,
  type KubernetesObject,
  keyText,
  labelsOf,
  nameOf,
  namespaceOf,
  type ResourceKey,
  resourceKeyOf,
  withNamespace,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isGroupKindNamePermitted, isLiveResourcePermitted } from '../project/permissions.ts';
import { effectiveSourceIntegrity, integrityError } from '../project/source-integrity.ts';
import { annotationValues, isIgnored, isSkipped, syncOptionValue, syncWave } from '../sync/annotations.ts';
import { type Reconciliation, reconcile } from '../sync/reconcile.ts';
import { getAppName, setAppInstance } from '../tracking/index.ts';
import { applicationHealth } from './app-health.ts';
import { isAnyHook, withoutDeletionHooks } from './hooks.ts';
import { impersonatedUser } from './impersonation.ts';
import { isManagedNamespace, managedNamespace } from './managed-namespace.ts';
import {
  type LoadedManifests,
  ManifestLoader,
  type ManifestLoaderOptions,
  parseManifests,
} from './manifests.ts';
import { isSelfReferenced } from './ownership.ts';
import type { AppStateCache, LiveCluster } from './ports.ts';
import { type ObjectPair, type StateDiff, type StateDiffOptions, stateDiffs } from './state-diff.ts';

/** What {@link StateComparer} works with. */
export interface StateComparerOptions extends ManifestLoaderOptions {
  cache: AppStateCache;
  /** Lets the API server compare the resources of all applications, unless they opt out. */
  serverSideDiff?: boolean;
  /** Age after which a comparison is no longer current; 0 for never. */
  statusRefreshMs?: number;
  /** How long errors of the repo server are ignored. */
  repoErrorGraceMs?: number;
  /** Time limit of each jq expression in ignore rules. */
  jqTimeoutMs?: number;
}

/** What to compare. */
export interface ComparisonQuery {
  application: Application;
  project: AppProject;
  sources: readonly ApplicationSource[];
  /** One for each source, or none to use those of the sources. */
  revisions: readonly string[];
  /** True when the application, or the revision it is synced to, has a list of sources. */
  isMultiSource: boolean;
  noCache?: boolean;
  noRevisionCache?: boolean;
  /** Manifests to use instead of the sources, as JSON. */
  localManifests?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}

/** A resource with the outcome of its comparison. */
export interface ManagedResource extends ResourceKey {
  version: string;
  target?: KubernetesObject | undefined;
  live?: KubernetesObject | undefined;
  diff: StateDiff;
  isHook: boolean;
}

/** The state of an application. */
export interface Comparison {
  syncStatus: SyncStatus;
  health: { status: HealthStatusCode; message: string };
  /** Summary of each resource for the status of the application. */
  resources: ResourceStatus[];
  managedResources: ManagedResource[];
  /** Input of a sync. */
  reconciliation: Reconciliation;
  /** The rules that the comparison followed. */
  diffOptions: StateDiffOptions;
  /** True when the API server compared the objects. */
  isServerSide: boolean;
  /** What was found; replaces older conditions of the {@link EVALUATED_CONDITIONS}. */
  conditions: ApplicationCondition[];
  /** Type of each source, such as `Helm`. */
  sourceTypes: string[];
  hasPreDeleteHooks: boolean;
  hasPostDeleteHooks: boolean;
  /** False when no source has relevant changes since the last comparison. */
  mayHaveChanges: boolean;
}

/** The types of conditions that a comparison finds. */
export const EVALUATED_CONDITIONS: readonly ApplicationConditionType[] = [
  'ComparisonError',
  'SharedResourceWarning',
  'RepeatedResourceWarning',
  'ExcludedResourceWarning',
];

const EMPTY_DIFF: StateDiff = { modified: false, normalizedLive: '{}', predictedLive: '{}' };

/** Compares applications with their live state. */
export class StateComparer {
  readonly #options: StateComparerOptions;
  readonly #manifests: ManifestLoader;
  /** When the repo server first failed, by instance name. */
  readonly #repoErrors = new Map<string, number>();

  constructor(options: StateComparerOptions) {
    this.#options = options;
    this.#manifests = new ManifestLoader(options);
  }

  /** Resolves revisions and tells whether they bring relevant changes, without generating manifests. */
  readonly checkRevisions: ManifestLoader['checkRevisions'] = (query) =>
    this.#manifests.checkRevisions(query);

  /**
   * Compares an application. Returns `undefined` when the repo server failed only recently: the last state is still
   * the best guess then.
   */
  async compare(query: ComparisonQuery): Promise<Comparison | undefined> {
    const { database, liveState, logger = silentLogger } = this.#options;
    const { destination } = query.application.spec;
    const cluster = await database.getDestinationCluster(destination);
    logger.info(
      `Comparing app state (cluster: ${cluster.server}, namespace: ${destination.namespace ?? ''})`,
      {
        application: qualifiedName(query.application),
      },
    );
    const findings = new Findings();
    const loaded = await this.#loadTargets(query, findings);
    if (!loaded) return undefined;
    let live: LiveCluster | Error;
    try {
      live = await liveState.getCluster(cluster, query.signal);
    } catch (error) {
      live = wrapError('Failed to load live state', error);
    }
    return new ComparisonRun(this.#options, query, cluster, live, loaded, findings).run();
  }

  async #loadTargets(query: ComparisonQuery, findings: Findings): Promise<LoadedManifests | undefined> {
    const { application, project, sources, localManifests = [], noRevisionCache = false } = query;
    if (localManifests.length > 0) {
      let objects: KubernetesObject[] = [];
      try {
        if (hasIntegrityCriteria(effectiveSourceIntegrity(project), sources))
          findings.addFailure('Cannot use local manifests when source integrity is enforced');
        else objects = parseManifests(localManifests);
      } catch (error) {
        findings.addFailure(`Failed to load local manifests: ${errorMessage(error)}`);
      }
      return { objects, responses: [], mayHaveChanges: false };
    }
    const name = instanceName(application, this.#options.namespace);
    try {
      const loaded = await this.#manifests.load(query);
      this.#repoErrors.delete(name);
      return loaded;
    } catch (error) {
      throwIfAborted(query.signal);
      const { repoErrorGraceMs = 0, logger = silentLogger } = this.#options;
      const firstSeen = this.#repoErrors.get(name);
      if (!noRevisionCache && (firstSeen === undefined || Date.now() - firstSeen < repoErrorGraceMs)) {
        logger.debug(`Ignoring repo error for now: ${errorMessage(error)}`, { application: name });
        if (firstSeen === undefined) this.#repoErrors.set(name, Date.now());
        return undefined;
      }
      findings.addFailure(`Failed to load target state: ${errorMessage(error)}`);
      return { objects: [], responses: [], mayHaveChanges: false };
    }
  }
}

/** What a comparison notices on its way. It goes on after errors, to show as much as possible. */
class Findings {
  readonly conditions: ApplicationCondition[] = [];
  /** True when objects are missing, so that nobody can tell what is in sync. */
  isIncomplete = false;

  add(type: ApplicationConditionType, message: string): void {
    this.conditions.push({ type, message });
  }

  addFailure(message: string): void {
    this.add('ComparisonError', message);
    this.isIncomplete = true;
  }
}

/** One comparison, after the manifests are loaded. */
class ComparisonRun {
  readonly #options: StateComparerOptions;
  readonly #query: ComparisonQuery;
  readonly #cluster: Cluster;
  readonly #live: LiveCluster | undefined;
  readonly #liveError: Error | undefined;
  readonly #loaded: LoadedManifests;
  readonly #findings: Findings;
  readonly #logger: Logger;

  constructor(
    options: StateComparerOptions,
    query: ComparisonQuery,
    cluster: Cluster,
    live: LiveCluster | Error,
    loaded: LoadedManifests,
    findings: Findings,
  ) {
    this.#options = options;
    this.#query = query;
    this.#cluster = cluster;
    if (live instanceof Error) this.#liveError = live;
    else this.#live = live;
    this.#loaded = loaded;
    this.#findings = findings;
    this.#logger = options.logger ?? silentLogger;
  }

  async run(): Promise<Comparison> {
    const { application, sources, revisions, isMultiSource } = this.#query;
    const { responses, mayHaveChanges } = this.#loaded;
    const { wanted, live } = await this.#loadObjects();
    const { targets, hasPreDeleteHooks, hasPostDeleteHooks } = withoutDeletionHooks(wanted);
    const reconciliation = reconcile(targets, live, this.#namespace, this.#isNamespaced);
    const { diffs, diffOptions, isServerSide } = await this.#diff(reconciliation);

    const { managedResources, resources, status } = this.#judge(reconciliation, diffs);
    const health = this.#checkHealth(managedResources, resources);
    for (const { sourceIntegrityResult } of responses) {
      const problem = integrityError(sourceIntegrityResult);
      if (problem) this.#findings.add('ComparisonError', problem.message);
    }
    const loadedRevisions = responses.map(({ revision = '' }) => revision);
    return {
      syncStatus: {
        status,
        comparedTo: comparedTo(application.spec, sources, isMultiSource),
        ...(isMultiSource
          ? { revisions: loadedRevisions }
          : { revision: loadedRevisions[0] ?? revisions[0] ?? '' }),
      },
      health,
      resources,
      managedResources,
      reconciliation,
      diffOptions,
      isServerSide,
      conditions: this.#findings.conditions,
      sourceTypes: responses.map(({ sourceType = '' }) => sourceType),
      hasPreDeleteHooks,
      hasPostDeleteHooks,
      mayHaveChanges,
    };
  }

  get #namespace(): string {
    return this.#query.application.spec.destination.namespace ?? '';
  }

  readonly #isNamespaced = (group: string, kind: string): boolean | undefined =>
    this.#live?.isNamespaced(group, kind);

  // -------------------------------------------------------------------------------------------------------------
  // Objects

  /** The objects that the application wants, and those it has. */
  async #loadObjects(): Promise<{ wanted: KubernetesObject[]; live: Map<string, KubernetesObject> }> {
    const { application } = this.#query;
    const normalized = this.#normalizeTargets(this.#loaded.objects);
    const { wanted, unwatched } = this.#withoutExcluded(normalized);
    const live = await this.#liveObjects(wanted);
    // An unwatched object may be live all the same, and would look like one to prune.
    for (const target of unwatched) live.delete(keyText(resourceKeyOf(target)));
    this.#removeForbidden(live);
    this.#warnAboutShared(live);

    // The sources rarely contain the managed namespace. It would be pruned without a target.
    if (!normalized.some((target) => isManagedNamespace(target, application))) {
      for (const object of live.values()) {
        if (!isManagedNamespace(object, application)) continue;
        const bare = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: nameOf(object) } };
        const target = managedNamespace(bare, object, application.spec.syncPolicy);
        if (target) wanted.push(target);
      }
    }
    return { wanted, live };
  }

  /** Puts targets in the right namespace and drops duplicates; the last one counts. */
  #normalizeTargets(objects: readonly KubernetesObject[]): KubernetesObject[] {
    const { settings, namespace: controlPlaneNamespace } = this.#options;
    const byKey = new Map<string, KubernetesObject[]>();
    for (const [index, object] of objects.entries()) {
      const { group, kind } = gvkOf(object);
      const isNamespaced = this.#isNamespaced(group, kind) !== false;
      let target = object;
      if (isNamespaced !== (namespaceOf(object) !== '')) {
        target = withNamespace(object, isNamespaced ? this.#namespace : '');
        try {
          // The namespace is a part of the tracking data.
          target = setAppInstance(target, {
            labelKey: settings.getAppInstanceLabelKey(),
            appName: instanceName(this.#query.application, controlPlaneNamespace),
            namespace: this.#namespace,
            trackingMethod: settings.getTrackingMethod(),
            installationId: settings.getInstallationId(),
          });
        } catch (error) {
          this.#findings.addFailure(
            `Failed to normalize target state: failed to set app instance label on resource ${kind}/${nameOf(object)}: ${errorMessage(error)}`,
          );
          return [];
        }
      }
      const key = resourceKeyOf(target);
      const { generateName } = target.metadata ?? {};
      const text = keyText(
        key.name === '' && generateName ? { ...key, name: `${generateName}${index}` } : key,
      );
      byKey.set(text, [...(byKey.get(text) ?? []), target]);
    }
    return [...byKey].map(([key, targets]) => {
      if (targets.length > 1) {
        const message = `Resource ${key} appeared ${targets.length} times among application resources.`;
        this.#findings.add('RepeatedResourceWarning', message);
      }
      return targets.at(-1)!;
    });
  }

  /** Leaves out targets that the settings exclude, and those that a selector there keeps from being watched. */
  #withoutExcluded(targets: readonly KubernetesObject[]): {
    wanted: KubernetesObject[];
    unwatched: KubernetesObject[];
  } {
    const filter = this.#options.settings.getResourcesFilter();
    const { server } = this.#cluster;
    const wanted: KubernetesObject[] = [];
    const unwatched: KubernetesObject[] = [];
    for (const target of targets) {
      const { group, kind } = gvkOf(target);
      const name = `Resource ${group}/${kind} ${nameOf(target)}`;
      const selector = filter.getLabelSelector(group, kind, server);
      if (filter.isExcludedResource(group, kind, server)) {
        this.#findings.add('ExcludedResourceWarning', `${name} is excluded in the settings`);
      } else if (selector && !parseSelector(selector).matches(labelsOf(target))) {
        const message = `${name} does not match the resource selector ${JSON.stringify(selector)} in the settings and is excluded`;
        this.#findings.add('ExcludedResourceWarning', message);
        unwatched.push(target);
      } else wanted.push(target);
    }
    return { wanted, unwatched };
  }

  async #liveObjects(targets: readonly KubernetesObject[]): Promise<Map<string, KubernetesObject>> {
    try {
      if (!this.#live) throw this.#liveError;
      return new Map(await this.#live.getManagedLiveObjects(this.#query.application, targets));
    } catch (error) {
      throwIfAborted(this.#query.signal);
      const message = errorMessage(error);
      this.#findings.addFailure(
        error === this.#liveError ? message : `Failed to load live state: ${message}`,
      );
      return new Map();
    }
  }

  /** Forgets live objects that the project does not permit. */
  #removeForbidden(live: Map<string, KubernetesObject>): void {
    const { project, application } = this.#query;
    const { database } = this.#options;
    for (const [key, object] of live) {
      try {
        const clusters = (name: string) => database.getProjectClusters(name);
        if (!isLiveResourcePermitted(project, object, this.#cluster, clusters)) live.delete(key);
      } catch (error) {
        this.#findings.addFailure(
          `Failed to check if live resource "${key}" is permitted in project "${application.spec.project}": ${errorMessage(error)}`,
        );
      }
    }
  }

  #warnAboutShared(live: ReadonlyMap<string, KubernetesObject>): void {
    const { settings, namespace } = this.#options;
    const { application } = this.#query;
    const method = settings.getTrackingMethod();
    for (const object of live.values()) {
      const owner = getAppName(
        object,
        settings.getAppInstanceLabelKey(),
        method,
        settings.getInstallationId(),
      );
      if (owner === '' || owner === instanceName(application, namespace)) continue;
      this.#findings.add(
        'SharedResourceWarning',
        `${gvkOf(object).kind}/${nameOf(object)} is part of applications ${qualifiedName(application)} and ${owner.replaceAll('_', '/')}`,
      );
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Differences

  async #diff(
    reconciliation: Reconciliation,
  ): Promise<{ diffs: StateDiff[]; diffOptions: StateDiffOptions; isServerSide: boolean }> {
    const { settings, jqTimeoutMs, logger, serverSideDiff = false } = this.#options;
    const { application, signal } = this.#query;
    const hasCompareOption = (option: string): boolean =>
      annotationValues(application, COMPARE_OPTIONS_ANNOTATION).includes(option);
    const isServerSide =
      !hasCompareOption('ServerSideDiff=false') &&
      (serverSideDiff ||
        hasCompareOption('ServerSideDiff=true') ||
        hasOption(application.spec.syncPolicy?.syncOptions, 'ServerSideApply=true'));
    const diffOptions: StateDiffOptions = {
      ignoreDifferences: application.spec.ignoreDifferences ?? [],
      overrides: settings.getResourceOverrides(),
      ignoreAggregatedRoles: settings.getResourceCompareOptions().ignoreAggregatedRoles,
      appLabelKey: settings.getAppInstanceLabelKey(),
      trackingMethod: settings.getTrackingMethod(),
      types: this.#live?.types,
      signal,
      ...(jqTimeoutMs ? { jqTimeoutMs } : {}),
      ...(logger ? { logger } : {}),
    };
    try {
      const diffs = await stateDiffs(reconciliation.resources, {
        ...diffOptions,
        cached: await this.#cachedDiffs(reconciliation, isServerSide),
        serverSide:
          isServerSide && this.#live
            ? {
                dryRun: this.#dryRunOn(this.#live),
                includeMutationWebhook: hasCompareOption('IncludeMutationWebhook=true'),
              }
            : undefined,
      });
      return { diffs, diffOptions, isServerSide };
    } catch (error) {
      throwIfAborted(signal);
      this.#findings.addFailure(`Failed to compare desired state to live state: ${errorMessage(error)}`);
      return { diffs: [], diffOptions, isServerSide };
    }
  }

  #dryRunOn(live: LiveCluster): ServerSideDryRun {
    const { project, application } = this.#query;
    const { settings } = this.#options;
    const operations = live.operations(
      application,
      impersonatedUser({ settings, project, application, cluster: this.#cluster, logger: this.#logger }),
    );
    return (config, manager, signal) => operations.dryRunApply(config, manager, signal);
  }

  /** The results of the last comparison if they are still good. */
  async #cachedDiffs(
    { resources }: Reconciliation,
    isServerSide: boolean,
  ): Promise<ResourceDiff[] | undefined> {
    const { application, sources, noCache, localManifests = [] } = this.#query;
    const { status, spec } = application;
    const { cache, namespace, statusRefreshMs = 0 } = this.#options;
    const { responses, mayHaveChanges } = this.#loaded;
    if (noCache || status?.sync?.status === 'Unknown' || requestedRefresh(application)) return undefined;
    // Dry runs of all resources are a burden for the API server, so age alone does not justify them.
    if (!isServerSide && isExpired(status, statusRefreshMs)) return undefined;
    if (responses.length !== sources.length) return undefined;
    if (!sameValue(status?.sync?.comparedTo, comparedTo(spec, sources))) return undefined;

    const revisions = responses.map(({ revision = '' }) => revision);
    const isNewRevision = !sameValue(syncedRevisions(status), revisions);
    if (isNewRevision) {
      const isUnchanged =
        localManifests.length === 0 &&
        !this.#findings.isIncomplete &&
        !mayHaveChanges &&
        sources.every(hasCheckedPaths);
      if (!isServerSide || !isUnchanged) return undefined;
    }
    const cached = await cache
      .getManagedResources(instanceName(application, namespace))
      .catch(() => undefined);
    // Manifests may contain the revision, and change with it although no file did.
    if (cached && isNewRevision && !haveSameTargets(cached, resources)) return undefined;
    return cached;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Status

  /** Derives the status of each resource and that of the application. */
  #judge(
    { resources, hooks }: Reconciliation,
    diffs: readonly StateDiff[],
  ): Pick<Comparison, 'managedResources' | 'resources'> & { status: SyncStatusCode } {
    const { application, project } = this.#query;
    const managedResources: ManagedResource[] = [];
    const summaries: ResourceStatus[] = [];
    let isOutOfSync = hasChangedNamespaceMetadata(application);
    for (const [index, { target, live }] of resources.entries()) {
      const object = live ?? target;
      if (!object) continue;
      const diff = diffs[index] ?? EMPTY_DIFF;
      const { version } = gvkOf(object);
      const key = resourceKeyOf(object);
      const isHook = isAnyHook(object);
      managedResources.push({ ...key, version, target, live, diff, isHook });

      let status = this.#statusOf({ target, live }, diff, isHook);
      const isExtraneous =
        !target && annotationValues(object, COMPARE_OPTIONS_ANNOTATION).includes('IgnoreExtraneous');
      if (status === 'OutOfSync' && !isExtraneous) isOutOfSync = true;

      const isNamespaced = this.#isNamespaced(key.group, key.kind) === true;
      if (!isGroupKindNamePermitted(project, key, key.name, isNamespaced)) status = 'Unknown';
      if (isNamespaced && key.namespace === '') {
        const gvk = `${key.group}/${version}, Kind=${key.kind}`;
        this.#findings.add('InvalidSpecError', `Namespace for ${key.name} ${gvk} is missing.`);
      }
      const hook =
        target ?? (isHook ? hooks.find((candidate) => isSameObject(candidate, object)) : undefined);
      summaries.push(
        withoutEmpty<ResourceStatus>({
          ...key,
          version,
          status: this.#findings.isIncomplete ? 'Unknown' : status,
          hook: isHook,
          requiresPruning: !target && this.#isOwn(target, live),
          requiresDeletionConfirmation:
            needsConfirmation(target, application) || needsConfirmation(live, application),
          syncWave: hook ? syncWave(hook) : 0,
        }),
      );
    }
    const status = isOutOfSync ? 'OutOfSync' : 'Synced';
    return {
      managedResources,
      resources: summaries,
      status: this.#findings.isIncomplete ? 'Unknown' : status,
    };
  }

  /** `undefined` for hooks, skipped objects and copies of tracked ones, which do not count. */
  #statusOf({ target, live }: ObjectPair, diff: StateDiff, isHook: boolean): SyncStatusCode | undefined {
    if (isHook || isIgnored(live ?? target) || isSkipped(target) || !this.#isOwn(target, live))
      return undefined;
    if (diff.modified || !target || !live) {
      // The next sync creates the namespace. Until then the application is not out of sync because of it.
      return !live && isManagedNamespace(target, this.#query.application) ? 'Synced' : 'OutOfSync';
    }
    return 'Synced';
  }

  #isOwn(target: KubernetesObject | undefined, live: KubernetesObject | undefined): boolean {
    const { settings } = this.#options;
    return isSelfReferenced(target, live, settings.getTrackingMethod(), settings.getInstallationId());
  }

  /** Adds the health of the resources to their summaries and returns that of the application. */
  #checkHealth(managed: readonly ManagedResource[], resources: ResourceStatus[]): Comparison['health'] {
    const { settings } = this.#options;
    const { status, message, error, ...health } = applicationHealth(
      this.#query.application,
      managed,
      customHealthChecks(settings.getResourceOverrides()),
      this.#logger,
    );
    if (error) this.#findings.add('ComparisonError', `error setting app health: ${error}`);
    health.resources.forEach((resourceHealth, index) => {
      if (resourceHealth) resources[index]!.health = resourceHealth;
    });
    return { status, message };
  }
}

/** True when the repo server looked at the files of the source, and not only at its version. */
const hasCheckedPaths = (source: ApplicationSource): boolean =>
  !isChartSource(source) && !isOciSource(source) && !(isRefSource(source) && source.path);

/** True when the cached results are about exactly these targets. */
function haveSameTargets(cached: readonly ResourceDiff[], pairs: readonly ObjectPair[]): boolean {
  const states = new Map(
    cached.map(({ group = '', kind = '', namespace = '', name = '', targetState = '' }) => [
      keyText({ group, kind, namespace, name }),
      targetState,
    ]),
  );
  return pairs.every(({ target, live }) => {
    const key = resourceKeyOf(target ?? live);
    // Secrets are cached without their values.
    if (target && key.group === '' && key.kind === 'Secret') return false;
    return states.get(keyText(key)) === (target ? stringifyJson(target) : 'null');
  });
}

const isSameObject = (a: KubernetesObject, b: KubernetesObject): boolean =>
  a.kind === b.kind && nameOf(a) === nameOf(b) && namespaceOf(a) === namespaceOf(b);

/** True when somebody has to confirm the deletion of an object. */
function needsConfirmation(object: KubernetesObject | undefined, { spec }: Application): boolean {
  if (!object) return false;
  return ['Delete', 'Prune'].some(
    (option) =>
      (syncOptionValue(object, option) ?? optionValue(spec.syncPolicy?.syncOptions, option)) === 'confirm',
  );
}
