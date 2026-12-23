/** Creates, changes and deletes the Applications of an ApplicationSet. */
import type { Application, ApplicationSet } from '../../api/types.ts';
import {
  HYDRATE_ANNOTATION,
  POST_DELETE_FINALIZER,
  PRE_DELETE_FINALIZER,
  qualifiedName,
  REFRESH_ANNOTATION,
  RESOURCES_FINALIZER,
} from '../../application/index.ts';
import { mapConcurrent } from '../../async.ts';
import { ArgoError, errorMessage, isArgoError, withContext, wrapError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { compareStrings, own, setOwn } from '../../json/index.ts';
import { createMergePatch } from '../../json/patch.ts';
import { type OwnerReference, parseApiVersion } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import { getDestinationCluster } from '../../project/destinations.ts';
import { type ClusterName, listClusterNames } from '../kubernetes.ts';
import type { AppSetDatabase } from '../ports.ts';
import { encode, sameStruct } from '../schema.ts';
import type { EventRecorder } from './events.ts';
import { type Comparison, createComparison, normalizeApplication } from './ignore-differences.ts';
import { API_VERSION, type ControllerObjects, controllerOf } from './objects.ts';

/** Annotations that other parts of Argo CD add to Applications. */
const PRESERVED_ANNOTATIONS = ['notified.notifications.argoproj.io', REFRESH_ANNOTATION, HYDRATE_ANNOTATION];

/** Prefixes of finalizers that the application controller adds for hooks. */
const PRESERVED_FINALIZERS = [PRE_DELETE_FINALIZER, POST_DELETE_FINALIZER];

/** Options of {@link ApplicationWriter}. */
export interface ApplicationWriterOptions {
  objects: ControllerObjects;
  database: AppSetDatabase;
  events: EventRecorder;
  /** Annotations and labels that every Application keeps, whatever its ApplicationSet says. */
  preservedAnnotations: readonly string[];
  preservedLabels: readonly string[];
  /** Applications of one ApplicationSet to write at the same time. */
  concurrentUpdates: number;
}

/**
 * Writes the Applications of ApplicationSets. When several Applications fail, the others are still written and the
 * error is that of the first one by name.
 */
export class ApplicationWriter {
  readonly #options: ApplicationWriterOptions;

  constructor(options: ApplicationWriterOptions) {
    this.#options = options;
  }

  /** Creates the Applications that are missing and changes the others where they differ. */
  async createOrUpdate(
    appSet: ApplicationSet,
    applications: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<void> {
    const comparison = createComparison(appSet.spec.ignoreApplicationDifferences, logger);
    await this.#forEach(applications, async (application) => {
      const name = application.metadata.name ?? '';
      const appLogger = logger.with({ application: qualifiedName(application) });
      const generated = normalizeApplication(application);
      const action = await this.#save(appSet, generated, comparison, signal);
      if (action === 'unchanged') {
        appLogger.debug('unchanged Application');
        return;
      }
      this.#options.events.record(appSet, action, `${action} Application ${quote(name)}`);
      appLogger.info(`${action} Application`);
    });
  }

  /** Creates the Applications that are missing and leaves the others as they are. */
  async createMissing(
    appSet: ApplicationSet,
    applications: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<void> {
    const known = new Set(
      this.#options.objects.ownedApplications(appSet).map(({ metadata }) => metadata.name),
    );
    const missing = applications.filter(({ metadata }) => !known.has(metadata.name));
    await this.createOrUpdate(appSet, missing, logger, signal);
  }

  async #save(
    appSet: ApplicationSet,
    generated: Application,
    comparison: Comparison,
    signal: AbortSignal,
  ): Promise<'created' | 'updated' | 'unchanged'> {
    const { objects } = this.#options;
    const found = objects.applications.get(qualifiedName(generated));
    const wanted = this.#merge(appSet, generated, found);
    if (!found) {
      await objects.createApplication(wanted, signal);
      return 'created';
    }
    const { live, desired } = comparison.comparable(normalizeApplication(found), wanted);
    if (sameStruct(live, desired)) return 'unchanged';
    const patch = createMergePatch(encode(live, 'Application'), encode(desired, 'Application'));
    await objects.patchApplication(found, patch as object, signal);
    return 'updated';
  }

  /** What an Application should be: everything that the ApplicationSet does not manage stays as it is. */
  #merge(
    { metadata: { name = '', uid = '' }, spec: { preservedFields } }: ApplicationSet,
    { metadata: { annotations, labels, finalizers = [], ...generated }, spec, operation }: Application,
    found: Application | undefined,
  ): Application {
    const { preservedAnnotations, preservedLabels } = this.#options;
    const {
      annotations: _a,
      labels: _l,
      finalizers: liveFinalizers = [],
      ...metadata
    } = found?.metadata ?? {};
    const keptAnnotations = withPreserved(annotations, found?.metadata.annotations, [
      ...(preservedFields?.annotations ?? []),
      ...preservedAnnotations,
      ...PRESERVED_ANNOTATIONS,
    ]);
    const keptLabels = withPreserved(labels, found?.metadata.labels, [
      ...(preservedFields?.labels ?? []),
      ...preservedLabels,
    ]);
    const hookFinalizers = PRESERVED_FINALIZERS.flatMap((prefix) =>
      liveFinalizers.filter((finalizer) => finalizer.startsWith(prefix) && !finalizers.includes(finalizer)),
    );
    const allFinalizers = [...finalizers, ...hookFinalizers];
    const owner: OwnerReference = {
      apiVersion: API_VERSION,
      kind: 'ApplicationSet',
      name,
      uid,
      controller: true,
      blockOwnerDeletion: true,
    };
    return {
      ...found,
      metadata: {
        ...metadata,
        ...(generated.name && { name: generated.name }),
        ...(generated.namespace && { namespace: generated.namespace }),
        ...(keptAnnotations && { annotations: keptAnnotations }),
        ...(keptLabels && { labels: keptLabels }),
        ...(allFinalizers.length > 0 && { finalizers: allFinalizers }),
        ownerReferences: withOwner({ metadata: { ...found?.metadata, ...generated } }, owner),
      },
      spec,
      ...(operation && { operation }),
    };
  }

  /** Deletes the Applications that are no longer generated. */
  async deleteObsolete(
    appSet: ApplicationSet,
    generated: readonly Application[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<void> {
    const { objects, database, events } = this.#options;
    const clusters = listClusterNames(database.getClusterSecrets(), logger);
    const names = new Set(generated.map(({ metadata }) => metadata.name));
    const obsolete = objects.ownedApplications(appSet).filter(({ metadata }) => !names.has(metadata.name));
    await this.#forEach(obsolete, async (application) => {
      const appLogger = logger.with({ application: qualifiedName(application) });
      const current = await this.#releaseLost(appSet, application, clusters, appLogger, signal);
      await objects.deleteApplication(current, signal);
      events.record(appSet, 'Deleted', `Deleted Application ${quote(application.metadata.name ?? '')}`);
      appLogger.info('Deleted application');
    });
  }

  /**
   * Removes the finalizer of an Application whose cluster is unknown. The application controller could not delete the
   * resources there, so the Application would stay forever.
   */
  async #releaseLost(
    appSet: ApplicationSet,
    application: Application,
    clusters: readonly ClusterName[],
    logger: Logger,
    signal: AbortSignal,
  ): Promise<Application> {
    const { name = '', finalizers = [] } = application.metadata;
    if (!finalizers.includes(RESOURCES_FINALIZER)) return application;
    if (this.#hasCluster(application, clusters, logger)) return application;
    const kept = finalizers.filter((finalizer) => finalizer !== RESOURCES_FINALIZER);
    const patch = { metadata: { finalizers: kept.length > 0 ? kept : null } };
    const changed = await withContext(
      'error updating finalizers',
      this.#options.objects.patchApplication(application, patch, signal),
    );
    const reason = 'finalizer before deletion, because application has an invalid destination';
    this.#options.events.record(appSet, 'Updated', `Updated Application ${quote(name)} ${reason}`);
    logger.info(`Updating application ${reason}`);
    return changed;
  }

  #hasCluster(application: Application, clusters: readonly ClusterName[], logger: Logger): boolean {
    const appName = application.metadata.name ?? '';
    try {
      const { server, name } = getDestinationCluster(
        application.spec.destination ?? {},
        this.#options.database,
      );
      if (clusters.some((cluster) => server === cluster.server || (name && name === cluster.name)))
        return true;
      logger.warn(`A match for the destination cluster for ${appName}, by server url, could not be found`);
    } catch (error) {
      logger.warn(`The destination cluster for ${appName} could not be found: ${errorMessage(error)}`);
    }
    return false;
  }

  /** Lets the Applications live on when their ApplicationSet is deleted. */
  async release(appSet: ApplicationSet, signal: AbortSignal): Promise<void> {
    const { objects } = this.#options;
    for (const application of objects.ownedApplications(appSet))
      await withContext(
        'error updating application',
        objects.patchApplication(application, { metadata: { ownerReferences: null } }, signal),
      );
  }

  async #forEach(
    applications: readonly Application[],
    work: (application: Application) => Promise<void>,
  ): Promise<void> {
    const errors = new Map<string, unknown>();
    await mapConcurrent(applications, Math.max(1, this.#options.concurrentUpdates), async (application) => {
      try {
        await work(application);
      } catch (error) {
        if (isArgoError(error, 'ABORTED')) throw error;
        errors.set(application.metadata.name ?? '', error);
      }
    });
    const [first] = [...errors.keys()].sort(compareStrings);
    if (first !== undefined) throw errors.get(first);
  }
}

/** Adds the values of `live` with the given keys. */
function withPreserved(
  generated: Record<string, string> | undefined,
  live: Record<string, string> | undefined,
  keys: readonly string[],
): Record<string, string> | undefined {
  const result = { ...generated };
  for (const key of keys) {
    const value = own(live, key);
    if (typeof value === 'string') setOwn(result, key, value);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** The owners of an Application with one more. Throws when something else controls it already. */
function withOwner(application: Pick<Application, 'metadata'>, owner: OwnerReference): OwnerReference[] {
  const { namespace = '', name = '', ownerReferences = [] } = application.metadata;
  const isSame = (other: OwnerReference): boolean =>
    parseApiVersion(other.apiVersion).group === parseApiVersion(owner.apiVersion).group &&
    other.kind === owner.kind &&
    other.name === owner.name;
  const current = controllerOf(application);
  if (current && !isSame(current)) {
    const message = `Object ${namespace}/${name} is already owned by another ${current.kind} controller ${current.name}`;
    throw wrapError('error while wrapping using MutateFn', new ArgoError('FAILED_PRECONDITION', message));
  }
  const index = ownerReferences.findIndex(isSame);
  return index === -1 ? [...ownerReferences, owner] : ownerReferences.with(index, owner);
}
