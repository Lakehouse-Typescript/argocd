/** The objects of Argo CD that the controller works with: read from memory, written through the API server. */
import type { Application, ApplicationSet, ApplicationSetStatus, AppProject } from '../../api/types.ts';
import { ResourceStore, type StoreChange, type StoreEvent, storeKey } from '../../application/store.ts';
import { sleep } from '../../async.ts';
import { hasReason } from '../../cluster/api-error.ts';
import { ArgoError, errorMessage, withContext } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { type KubernetesObject, nameOf, type OwnerReference } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import { REFRESH_ANNOTATION } from '../application-set.ts';
import { type ObjectReader, objectReader, RESOURCES } from '../kubernetes.ts';
import type { KubernetesApi } from '../ports.ts';
import { decode, encode, sameStruct } from '../schema.ts';

export const API_VERSION = 'argoproj.io/v1alpha1';

/** Attempts to write a status while others change the same object. */
const STATUS_ATTEMPTS = 5;
const CONFLICT_DELAY_MS = 10;

/** Options of {@link ControllerObjects}. */
export interface ControllerObjectsOptions {
  kube: KubernetesApi;
  /** Namespace of Argo CD, where the projects are. */
  namespace: string;
  /** Namespace of the ApplicationSets; empty for all. */
  watchedNamespace: string;
  /** Let the API server check every change without storing it. */
  dryRun?: boolean;
  logger: Logger;
}

/** The owner of an object that its garbage collection depends on, if there is one. */
export const controllerOf = ({ metadata }: Pick<Application, 'metadata'>): OwnerReference | undefined =>
  metadata.ownerReferences?.find(({ controller }) => controller === true);

/** Reads ApplicationSets, Applications and projects from memory and takes over its own changes at once. */
export class ControllerObjects {
  readonly applicationSets: ResourceStore<ApplicationSet>;
  readonly applications: ResourceStore<Application>;
  readonly projects: ResourceStore<AppProject>;
  /** Reads projects from memory and everything else from the API server. */
  readonly reader: ObjectReader;
  /** Reads the current version of everything. */
  readonly liveReader: ObjectReader;
  readonly #options: ControllerObjectsOptions;
  readonly #written = new WeakSet<Application>();

  constructor(options: ControllerObjectsOptions) {
    const { kube, logger } = options;
    this.#options = options;
    this.applicationSets = new ResourceStore(logger);
    this.applications = new ResourceStore(logger);
    const projects = new ResourceStore<AppProject>(logger);
    this.projects = projects;
    const live = objectReader(kube, true);
    this.liveReader = objectReader(kube, false);
    this.reader = {
      async get(kind, namespace, name, signal) {
        if (kind !== 'AppProject') return live.get(kind, namespace, name, signal);
        const project = projects.get(`${namespace}/${name}`);
        if (!project) throw notFound(kind, name);
        return project as Awaited<ReturnType<typeof live.get<typeof kind>>>;
      },
    };
  }

  /** Follows the objects until the signal is aborted. `onReady` is called once, when all objects are known. */
  async follow(signal: AbortSignal, onReady: () => void): Promise<void> {
    const { kube, namespace, watchedNamespace, logger } = this.#options;
    let missing = 3;
    const readyOnce = (): (() => void) => {
      let isReady = false;
      return () => {
        if (isReady) return;
        isReady = true;
        missing--;
        if (missing === 0) onReady();
      };
    };
    await Promise.all([
      this.applicationSets.follow(
        (watchSignal) => watch(kube, 'ApplicationSet', watchedNamespace, decodeAppSet, logger, watchSignal),
        signal,
        readyOnce(),
      ),
      this.applications.follow(
        (watchSignal) => watch(kube, 'Application', watchedNamespace, decodeApplication, logger, watchSignal),
        signal,
        readyOnce(),
      ),
      this.projects.follow(
        (watchSignal) => watch(kube, 'AppProject', namespace, readProject, logger, watchSignal),
        signal,
        readyOnce(),
      ),
    ]);
  }

  /** Calls the listener for changes of Applications by others, and for all deletions. */
  onApplicationChange(listener: (change: StoreChange<Application>) => void): void {
    this.applications.onChange((change) => {
      if (!change.after || !this.#written.has(change.after)) listener(change);
    });
  }

  /** The Applications that belong to an ApplicationSet. */
  ownedApplications({ metadata }: ApplicationSet): Application[] {
    return [...this.applications.values()].filter((application) => {
      if (application.metadata.namespace !== metadata.namespace) return false;
      const { apiVersion, kind, name } = controllerOf(application) ?? {};
      return apiVersion === API_VERSION && kind === 'ApplicationSet' && name === metadata.name;
    });
  }

  async createApplication(application: Application, signal: AbortSignal): Promise<void> {
    const { kube, dryRun = false } = this.#options;
    const object = { ...encode(application, 'Application'), apiVersion: API_VERSION, kind: 'Application' };
    const saved = await kube.create(RESOURCES.Application, object, { dryRun, signal });
    if (!dryRun) this.applications.apply({ type: 'ADDED', object: decodeApplication(saved) });
  }

  /** Changes an Application with a merge patch and returns it as it is then. */
  async patchApplication(application: Application, patch: object, signal: AbortSignal): Promise<Application> {
    const { kube, dryRun = false } = this.#options;
    const { name = '', namespace = '' } = application.metadata;
    try {
      const options = { namespace, dryRun, signal };
      const saved = decodeApplication(await kube.patch(RESOURCES.Application, name, 'merge', patch, options));
      const known = this.applications.get(storeKey(saved));
      if (!dryRun && known?.metadata.uid === saved.metadata.uid) {
        this.#written.add(saved);
        this.applications.apply({ type: 'MODIFIED', object: saved });
      }
      return saved;
    } catch (error) {
      // Otherwise the next attempt would work with an object that is gone.
      if (hasReason(error, 'NotFound')) this.applications.evict(application);
      throw error;
    }
  }

  /** Deletes an Application. Returns false when it was gone already. */
  async deleteApplication(application: Application, signal: AbortSignal): Promise<boolean> {
    const { kube, dryRun = false } = this.#options;
    const { name = '', namespace = '', finalizers = [] } = application.metadata;
    try {
      await kube.delete(RESOURCES.Application, name, { namespace, dryRun, signal });
    } catch (error) {
      if (!hasReason(error, 'NotFound')) throw error;
      this.applications.evict(application);
      return false;
    }
    // With finalizers it lives on until somebody has cleaned up.
    if (!dryRun && finalizers.length === 0) this.applications.apply({ type: 'DELETED', object: application });
    return true;
  }

  /**
   * Changes the metadata of an ApplicationSet with a merge patch. Throws an error with the reason `Conflict` when
   * somebody else has changed it, because lists of finalizers can only be replaced as a whole.
   */
  async patchMetadata(
    appSet: ApplicationSet,
    metadata: object,
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    const { kube, dryRun = false } = this.#options;
    const { name = '', namespace = '', resourceVersion } = appSet.metadata;
    const patch = { metadata: { ...metadata, resourceVersion } };
    const options = { namespace, dryRun, signal };
    const saved = decodeAppSet(await kube.patch(RESOURCES.ApplicationSet, name, 'merge', patch, options));
    if (!dryRun) this.applicationSets.writeBack(saved);
    return saved;
  }

  /** Marks an ApplicationSet for a refresh. The change comes back through the watch and wakes the controller. */
  async requestRefresh({ metadata }: ApplicationSet, signal: AbortSignal): Promise<void> {
    const { kube, dryRun = false } = this.#options;
    const { name = '', namespace = '' } = metadata;
    const patch = { metadata: { annotations: { [REFRESH_ANNOTATION]: 'true' } } };
    await kube.patch(RESOURCES.ApplicationSet, name, 'merge', patch, { namespace, dryRun, signal });
  }

  /** Changes the status of an ApplicationSet and returns the ApplicationSet as it is then. */
  async updateStatus(
    appSet: ApplicationSet,
    change: (status: ApplicationSetStatus) => ApplicationSetStatus,
    signal: AbortSignal,
  ): Promise<ApplicationSet> {
    const { kube, dryRun = false } = this.#options;
    const { namespace = '' } = appSet.metadata;
    for (let attempt = 1; ; attempt++) {
      const current = await withContext(
        'error fetching updated application set',
        this.#latest(appSet, attempt > 1, signal),
      );
      const status = change(current.status ?? {});
      if (sameStruct(status, current.status)) return current;
      try {
        const object = { ...encode({ ...current, status }, 'ApplicationSet') };
        const options = { namespace, subresource: 'status', dryRun, signal };
        const saved = decodeAppSet(await kube.update(RESOURCES.ApplicationSet, object, options));
        if (!dryRun) this.applicationSets.writeBack(saved);
        return saved;
      } catch (error) {
        if (attempt >= STATUS_ATTEMPTS || !hasReason(error, 'Conflict')) throw error;
      }
      await sleep(CONFLICT_DELAY_MS, signal);
    }
  }

  async #latest(appSet: ApplicationSet, isLive: boolean, signal: AbortSignal): Promise<ApplicationSet> {
    const { name = '', namespace = '' } = appSet.metadata;
    if (isLive) {
      const object = await this.#options.kube.get(RESOURCES.ApplicationSet, name, { namespace, signal });
      return decodeAppSet(object);
    }
    const known = this.applicationSets.get(storeKey(appSet));
    if (!known) throw notFound('ApplicationSet', name);
    return known;
  }
}

const notFound = (kind: string, name: string): ArgoError =>
  new ArgoError('NOT_FOUND', `${kind}.argoproj.io ${quote(name)} not found`);

const decodeAppSet = (object: KubernetesObject): ApplicationSet =>
  withoutManagers(decode(object, 'ApplicationSet'));

const decodeApplication = (object: KubernetesObject): Application =>
  withoutManagers(decode(object, 'Application'));

/** The API server has checked the types of all fields. */
const readProject = (object: KubernetesObject): AppProject => ({ metadata: {}, ...object }) as AppProject;

/** Nobody reads the managers here, and they take a lot of memory. */
function withoutManagers<T extends Pick<Application, 'metadata'>>(object: T): T {
  const { managedFields: _, ...metadata } = object.metadata;
  return { ...object, metadata };
}

/** Lists and then watches one kind. Objects that cannot be read are logged and left out. */
async function* watch<T>(
  kube: KubernetesApi,
  kind: 'Application' | 'ApplicationSet' | 'AppProject',
  namespace: string,
  read: (object: KubernetesObject) => T,
  logger: Logger,
  signal: AbortSignal,
): AsyncGenerator<StoreEvent<T>, void, undefined> {
  const type = RESOURCES[kind];
  const readAll = (items: readonly KubernetesObject[]): T[] =>
    items.flatMap((item) => {
      try {
        // Items of a list do not say what they are.
        return [read({ ...item, apiVersion: API_VERSION, kind })];
      } catch (error) {
        logger.error(`Ignoring ${kind} ${nameOf(item)}: ${errorMessage(error)}`);
        return [];
      }
    });
  const objects: T[] = [];
  let resourceVersion = '';
  for await (const chunk of kube.listAll(type, { namespace, signal })) {
    objects.push(...readAll(chunk.items));
    resourceVersion = chunk.resourceVersion;
  }
  yield { type: 'SYNC', objects };
  for await (const event of kube.watchForever(type, { namespace, signal, resourceVersion })) {
    if (event.type === 'BOOKMARK') continue;
    for (const object of readAll([event.object])) yield { type: event.type, object };
  }
}
