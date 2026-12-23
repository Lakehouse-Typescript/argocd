/**
 * Keeps the state of a cluster in memory: lists every kind once and then follows the changes. Port of gitops-engine's
 * `pkg/cache`.
 *
 * The cache knows all objects, but keeps the manifests only of those that the caller asks for. Reads are answered from
 * memory; they see the last known state also while the cache is reading the cluster again.
 */
import { mapConcurrent, retry, sleep, throwIfAborted } from '../async.ts';
import type { ResourcesFilter } from '../controller/ports.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { getArray, getString } from '../json/index.ts';
import {
  type GroupVersionKind,
  gvkOf,
  isCrd,
  type KubernetesObject,
  keyText,
  nameOf,
  namespaceOf,
  type ResourceKey,
  resourceKeyOf,
} from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { TypeParser } from '../smd/index.ts';
import { isTransient } from './api-error.ts';
import { ResourceOperations } from './apply.ts';
import { type ClusterCacheSettings, DEFAULT_CACHE_SETTINGS } from './cache-settings.ts';
import type { KubeClient } from './client.ts';
import { Discovery, type WatchableResource, wrap } from './discovery.ts';
import { type HierarchyVisitor, iterateHierarchy } from './hierarchy.ts';
import type { ResourceInfo } from './info.ts';
import { ConcurrencyLimiter } from './rate-limiter.ts';
import { ownersOf, Resource } from './resource.ts';
import { ResourceStore } from './resource-store.ts';
import { type WatchEvent, watchForever } from './watch.ts';

/**
 * What to do with kinds that the account may not list. `disabled`: the sync fails. `normal`: they are left out.
 * `strict`: they are left out when an access review confirms that they are not allowed.
 */
export type RespectRbac = 'disabled' | 'normal' | 'strict';

/** What the cache watches and how it describes objects. {@link ClusterCache.invalidate} can change it. */
export interface ClusterCacheScope {
  client: KubeClient;
  /** Only these namespaces; all of them when the list is empty. */
  namespaces?: readonly string[] | undefined;
  /** Also cluster-scoped objects, although `namespaces` is set. */
  clusterResources?: boolean | undefined;
  filter?: ResourcesFilter | undefined;
  respectRbac?: RespectRbac | undefined;
  compressManifests?: boolean | undefined;
  /** Derives from an object what the cache keeps about it. `isRoot` is false for objects with an owner. */
  describe: (object: KubernetesObject, isRoot: boolean) => { info: ResourceInfo; keepManifest: boolean };
}

/** Options of {@link ClusterCache}. */
export interface ClusterCacheOptions extends ClusterCacheScope {
  settings?: Partial<ClusterCacheSettings> | undefined;
  /**
   * Called after an object changed or was removed, with all objects of its namespace. A sync of the whole cluster does
   * not call it.
   */
  onResourceUpdated?: (
    after: Resource | undefined,
    before: Resource | undefined,
    siblings: ReadonlyMap<string, Resource>,
  ) => void;
  /** Called for every event of the API server. */
  onEvent?: (event: WatchEvent) => void;
  /** Called after events were processed. */
  onEventsProcessed?: (durationMs: number, count: number) => void;
  logger?: Logger | undefined;
}

/** State of a {@link ClusterCache}. */
export interface ClusterCacheStatus {
  server: string;
  /** Such as `v1.37.4`; empty before the first sync. */
  serverVersion: string;
  /** Every kind in every version. */
  apiResources: readonly GroupVersionKind[];
  resourcesCount: number;
  /** Number of watched kinds. */
  apisCount: number;
  lastSyncTime: Date | undefined;
  syncError: ArgoError | undefined;
}

/** A kind that is being watched, until `abort` is aborted. */
interface WatchedKind {
  resource: WatchableResource;
  abort: AbortController;
}

/** Everything that runs in the background from one sync to the next. */
interface Run {
  readonly abort: AbortController;
  /** By {@link kindText}. */
  readonly kinds: Map<string, WatchedKind>;
  /** Keys of the objects that were found so far; `undefined` once the sync has ended. */
  found: Set<string> | undefined;
  /** Groups of extension API servers that are waited for. */
  readonly awaitedGroups: Set<string>;
  refreshing: Promise<void>;
  /** A refresh that did not start yet. */
  nextRefresh: Promise<void> | undefined;
}

const RESTART_DELAY = 1000;
/** Events are processed for at most this time before other work gets a chance. */
const EVENT_SLICE = 20;
const PARALLEL_READS = 20;

const kindText = ({ group, kind }: { group: string; kind: string }): string =>
  group === '' ? kind : `${kind}.${group}`;

/** The live state of one cluster. Call {@link ensureSynced} before reading, and {@link close} at the end. */
export class ClusterCache implements AsyncDisposable {
  #scope: ClusterCacheScope;
  #discovery: Discovery;
  #operations: ResourceOperations;
  readonly #options: ClusterCacheOptions;
  readonly #settings: ClusterCacheSettings;
  readonly #logger: Logger;
  readonly #listing: ConcurrencyLimiter;

  readonly #store = new ResourceStore();
  #namespaced = new Map<string, boolean>();
  #apiResources: readonly GroupVersionKind[] = [];
  #serverVersion = '';
  #types: TypeParser | undefined;

  #run = newRun();
  #syncing: Promise<void> | undefined;
  #synced: { at: number; time: Date; error: ArgoError | undefined } | undefined;
  #isClosed = false;

  #events: WatchEvent[] = [];
  #eventTimer: NodeJS.Timeout | undefined;

  constructor(options: ClusterCacheOptions) {
    this.#options = options;
    this.#scope = options;
    this.#settings = { ...DEFAULT_CACHE_SETTINGS, ...options.settings };
    this.#logger = options.logger ?? silentLogger;
    this.#listing = new ConcurrencyLimiter(this.#settings.listConcurrency);
    this.#discovery = new Discovery(options.client, this.#logger);
    this.#operations = this.#createOperations();
  }

  #createOperations(): ResourceOperations {
    return new ResourceOperations(this.#scope.client, { discovery: this.#discovery, logger: this.#logger });
  }

  // -------------------------------------------------------------------------------------------------------------
  // State

  /** Version of the API server, such as `v1.37.4`. */
  get serverVersion(): string {
    return this.#serverVersion;
  }

  /** Every kind in every version that the API server offers, including those of new custom resource definitions. */
  get apiResources(): readonly GroupVersionKind[] {
    return this.#apiResources;
  }

  /** The schema of the cluster. */
  get types(): TypeParser | undefined {
    return this.#types;
  }

  /** Finds out how kinds are served, with a short memory. */
  get discovery(): Discovery {
    return this.#discovery;
  }

  /** The state of the cache, for the user interface and for metrics. */
  status(): ClusterCacheStatus {
    return {
      server: this.#scope.client.server,
      serverVersion: this.#serverVersion,
      apiResources: this.#apiResources,
      resourcesCount: this.#store.size,
      apisCount: this.#run.kinds.size,
      lastSyncTime: this.#synced?.time,
      syncError: this.#synced?.error,
    };
  }

  /** Whether objects of a kind live in namespaces; `undefined` for kinds that are not watched. */
  isNamespaced(group: string, kind: string): boolean | undefined {
    return this.#namespaced.get(kindText({ group, kind }));
  }

  /** One object by its `keyText`. */
  get(key: string): Resource | undefined {
    return this.#store.get(key);
  }

  /** The objects of a namespace by key, or the cluster-scoped ones when it is empty. */
  inNamespace(namespace: string): ReadonlyMap<string, Resource> {
    return this.#store.inNamespace(namespace);
  }

  /** The pods on a node. */
  podsOnNode(name: string): Iterable<Resource> {
    return this.#store.podsOnNode(name);
  }

  /** Visits the given objects and everything that belongs to them, see {@link iterateHierarchy}. */
  iterateHierarchy(keys: Iterable<ResourceKey>, visit: HierarchyVisitor): void {
    iterateHierarchy(this.#store, Array.from(keys, keyText), visit);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Sync

  /**
   * Waits until the cache has read the cluster, and starts that if needed. Throws the error of the last sync for some
   * seconds before trying again. Aborting the signal ends the waiting only.
   */
  async ensureSynced(signal?: AbortSignal): Promise<void> {
    while (true) {
      throwIfAborted(signal);
      if (this.#isClosed) throw new ArgoError('ABORTED', 'the cluster cache was closed');
      const synced = this.#currentSync();
      if (synced?.error) throw synced.error;
      if (synced) return;
      this.#syncing ??= this.#sync().finally(() => {
        this.#syncing = undefined;
      });
      await abortable(this.#syncing, signal);
    }
  }

  /** The last sync, unless it is time for another one. */
  #currentSync(): { error: ArgoError | undefined } | undefined {
    if (!this.#synced) return undefined;
    const { resyncMs, syncRetryMs } = this.#settings;
    const maxAge = this.#synced.error ? syncRetryMs : resyncMs || Number.POSITIVE_INFINITY;
    return performance.now() - this.#synced.at < maxAge ? this.#synced : undefined;
  }

  /** Stops watching, so that the next {@link ensureSynced} reads everything again, after the given changes. */
  invalidate(changes: Partial<ClusterCacheScope> = {}): void {
    stop(this.#run);
    this.#run = newRun();
    this.#dropEvents();
    this.#synced = undefined;
    this.#scope = { ...this.#scope, ...changes };
    if (changes.client) {
      this.#discovery = new Discovery(changes.client, this.#logger);
      this.#operations = this.#createOperations();
    }
    this.#logger.info('Invalidated cluster');
  }

  /** Stops everything that runs in the background. The client is not closed. */
  close(): void {
    this.#isClosed = true;
    stop(this.#run);
    this.#dropEvents();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.#syncing;
  }

  /** Reads the cluster and stores the outcome, unless the cache was invalidated in the meantime. Never rejects. */
  async #sync(): Promise<void> {
    stop(this.#run);
    this.#dropEvents();
    const run = newRun();
    this.#run = run;
    this.#logger.info('Start syncing cluster');
    const started = performance.now();
    let failure: ArgoError | undefined;
    try {
      await this.#readCluster(run);
    } catch (error) {
      failure =
        error instanceof ArgoError ? error : new ArgoError('INTERNAL', errorMessage(error), { cause: error });
      stop(run);
    }
    if (this.#run !== run || this.#isClosed) return;
    const at = performance.now();
    this.#synced = { at, time: new Date(), error: failure };
    const fields = { total_ms: Math.round(at - started) };
    if (failure) this.#logger.error('Failed to sync cluster', { ...fields, error: failure.message });
    else this.#logger.info('Cluster successfully synced', fields);
  }

  async #readCluster(run: Run): Promise<void> {
    const { signal } = run.abort;
    const { client, filter } = this.#scope;
    this.#serverVersion = await context('failed to get server version', this.#discovery.kubeVersion(signal));
    const all = this.#discovery.watchableResources({ preferred: false, signal });
    this.#apiResources = (await context('failed to get api resources', all)).map(toGvk);
    const watched = await context(
      'failed to get api resources',
      this.#discovery.watchableResources({ preferred: true, ...(filter ? { filter } : {}), signal }),
    );
    await context('failed to load open api schema while syncing cluster cache', this.#loadTypes(signal));
    const kinds = watched.map((resource) => this.#addKind(run, resource));
    const start = async (kind: WatchedKind): Promise<void> => {
      try {
        await this.#startKind(run, kind);
      } catch (error) {
        stop(run); // the other kinds are not needed any more
        throw error;
      }
    };
    await context(`failed to sync cluster ${client.server}`, mapConcurrent(kinds, kinds.length, start));
    this.#forgetMissing(run);
  }

  /** Drops what the sync did not find again. During the sync, readers could still see it. */
  #forgetMissing(run: Run): void {
    for (const { key } of [...this.#store.values()]) if (!run.found?.has(key)) this.#store.delete(key);
    run.found = undefined;
    this.#keepKinds(run.kinds);
  }

  /** Forgets whether other kinds than these are namespaced. */
  #keepKinds(kinds: { has(kind: string): boolean }): void {
    for (const kind of this.#namespaced.keys()) if (!kinds.has(kind)) this.#namespaced.delete(kind);
  }

  async #loadTypes(signal: AbortSignal): Promise<void> {
    const document = this.#scope.client.requestJson({ path: '/openapi/v2', signal });
    const types = TypeParser.fromOpenApi(await context('error getting openapi schema', document));
    if (types.duplicates.length > 0)
      this.#logger.info('Duplicate GVKs detected in OpenAPI schema. This could cause inaccurate diffs.', {
        gvks: types.duplicates,
      });
    this.#types = types;
  }

  #addKind(run: Run, resource: WatchableResource): WatchedKind {
    const kind = { resource, abort: new AbortController() };
    run.kinds.set(kindText(resource), kind);
    this.#namespaced.set(kindText(resource), resource.namespaced);
    return kind;
  }

  /** The namespaces to watch a kind in. An empty name stands for all of them, and for cluster-scoped kinds. */
  #namespacesFor(resource: WatchableResource): readonly string[] {
    const { namespaces = [], clusterResources = false } = this.#scope;
    if (namespaces.length === 0 || (!resource.namespaced && clusterResources)) return [''];
    return resource.namespaced ? namespaces : [];
  }

  /** Lists a kind for the first time and goes on to watch it in the background. */
  async #startKind(run: Run, kind: WatchedKind): Promise<void> {
    const { signal } = kind.abort;
    const namespaces = this.#namespacesFor(kind.resource);
    let left = namespaces.length;
    await mapConcurrent(namespaces, PARALLEL_READS, async (namespace) => {
      try {
        const version = await this.#list(kind.resource, namespace, signal, (object) => {
          const resource = this.#toResource(object);
          run.found?.add(resource.key);
          this.#store.set(resource);
        });
        void this.#watch(run, kind, namespace, version);
      } catch (error) {
        throwIfAborted(signal);
        const problem = wrap(`failed to load initial state of resource ${kindText(kind.resource)}`, error);
        const isGone = isArgoError(error, 'NOT_FOUND') && !(await this.#isServed(kind.resource, signal));
        if (!isGone && !this.#isRestricted(error)) throw problem;
        if (!isGone && (await this.#isAllowed(kind.resource, error, signal))) throw problem;
        left--;
      }
    });
    if (left === 0 && namespaces.length > 0) this.#removeKind(run, kind);
  }

  /** Whether the server still has a kind. Its definition can be deleted between the discovery and the first list. */
  async #isServed({ group, version, name }: WatchableResource, signal: AbortSignal): Promise<boolean> {
    const path = group === '' ? `/api/${version}` : `/apis/${group}/${version}`;
    try {
      const answer = await this.#scope.client.requestJson({ path, signal });
      return getArray(answer, 'resources').some((resource) => getString(resource, 'name') === name);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return false;
      throw error;
    }
  }

  #removeKind(run: Run, { resource, abort }: WatchedKind): void {
    run.kinds.delete(kindText(resource));
    this.#namespaced.delete(kindText(resource));
    abort.abort();
  }

  #toResource(object: KubernetesObject): Resource {
    const owners = ownersOf(object);
    const { info, keepManifest } = this.#scope.describe(object, owners.length === 0);
    const compress = this.#scope.compressManifests === true;
    return new Resource(object, { owners, info, keepManifest, compress });
  }

  /** Lists a kind page by page. Returns the version from which on it can be watched. */
  #list(
    resource: WatchableResource,
    namespace: string,
    signal: AbortSignal,
    add: (object: KubernetesObject) => void,
  ): Promise<string> {
    const { listPageSize, listAttempts, listBackoff } = this.#settings;
    const { client } = this.#scope;
    return this.#listing.run(async () => {
      const options = { namespace, labelSelector: resource.labelSelector, limit: listPageSize, signal };
      let version = '';
      const pages = client.listAll(resource, options, (work) =>
        retry(work, {
          attempts: listAttempts,
          delayMs: 10,
          factor: listBackoff ? 5 : 1,
          isRetryable: (error) => !signal.aborted && isTransient(error),
          signal,
        }),
      );
      try {
        for await (const page of pages) {
          throwIfAborted(signal);
          version = page.resourceVersion;
          for (const object of page.items) add(object);
        }
      } catch (error) {
        throw wrap('failed to list resources', error);
      }
      return version;
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Permissions

  #isRestricted(error: unknown): boolean {
    const { respectRbac = 'disabled' } = this.#scope;
    return respectRbac !== 'disabled' && isArgoError(error, 'UNAUTHENTICATED', 'PERMISSION_DENIED');
  }

  /** In strict mode, asks the API server whether a kind may be listed after all. */
  async #isAllowed(resource: WatchableResource, cause: unknown, signal: AbortSignal): Promise<boolean> {
    if (this.#scope.respectRbac !== 'strict') return false;
    try {
      for (const namespace of this.#namespacesFor(resource)) {
        const review = await context(
          'failed to create self subject access review',
          this.#reviewAccess(resource, namespace, signal),
        );
        if (review) return true;
      }
      return false;
    } catch (error) {
      throw new ArgoError(
        'KUBERNETES_API',
        `failed to check permissions for resource ${kindText(resource)}: ${errorMessage(error)}, original error=${errorMessage(cause)}`,
        { cause: error },
      );
    }
  }

  /**
   * The group of the kind is not part of the question, as in the original. So the answer for kinds of an extension API
   * server is no, and one that refuses the list by itself does not make the whole sync fail.
   */
  async #reviewAccess(resource: WatchableResource, namespace: string, signal: AbortSignal): Promise<boolean> {
    const type = { group: 'authorization.k8s.io', version: 'v1', name: 'selfsubjectaccessreviews' };
    const review = await this.#scope.client.create(
      type,
      {
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: { resourceAttributes: { namespace: namespace || '*', verb: 'list', resource: resource.name } },
      },
      { signal },
    );
    const status = review.status as { allowed?: boolean } | undefined;
    return status?.allowed === true;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Watches

  /** Follows the changes of a kind until it is aborted. Reads it again after errors, and from time to time. */
  async #watch(run: Run, kind: WatchedKind, namespace: string, version: string): Promise<void> {
    const { signal } = kind.abort;
    const name = kindText(kind.resource);
    let resourceVersion = version;
    while (!signal.aborted) {
      try {
        if (resourceVersion === '') resourceVersion = await this.#reload(kind.resource, namespace, signal);
        await this.#follow(run, kind, namespace, resourceVersion);
      } catch (error) {
        if (signal.aborted) return;
        if (isArgoError(error, 'NOT_FOUND')) {
          this.#stopKind(run, kind);
          return;
        }
        this.#logger.debug(`Failed to watch ${name} on ${this.#scope.client.server}`, {
          error: errorMessage(error),
        });
      }
      resourceVersion = '';
      // After an outage all kinds are read again, but not all in the same moment.
      await sleep(RESTART_DELAY * (1 + Math.random()), signal).catch(() => undefined);
    }
  }

  /** Lists a kind again and tells about everything that changed while it was not watched. */
  async #reload(resource: WatchableResource, namespace: string, signal: AbortSignal): Promise<string> {
    const found = new Set<string>();
    const changed: Resource[] = [];
    const version = await context(
      `failed to load initial state of resource ${kindText(resource)}`,
      this.#list(resource, namespace, signal, (object) => {
        const key = keyText(resourceKeyOf(object));
        found.add(key);
        const known = this.#store.get(key);
        const isSame = known?.resourceVersion === getString(object, 'metadata', 'resourceVersion');
        if (!isSame) changed.push(this.#toResource(object));
      }),
    );
    throwIfAborted(signal);
    // Events that still wait are older than the list.
    this.#processEvents();
    for (const item of changed) this.#update(item);
    this.#removeKindExcept(resource, namespace, found);
    return version;
  }

  #removeKindExcept(resource: WatchableResource, namespace: string, found: ReadonlySet<string>): void {
    const candidates = namespace === '' ? this.#store.values() : this.#store.inNamespace(namespace).values();
    const gone = [...candidates].filter(
      ({ kind, group, key }) => kind === resource.kind && group === resource.group && !found.has(key),
    );
    for (const { key } of gone) this.#remove(key);
  }

  /** Watches a kind until something fails or it is time to list it again. */
  async #follow(run: Run, kind: WatchedKind, namespace: string, resourceVersion: string): Promise<void> {
    const { watchResyncMs } = this.#settings;
    const round = new AbortController();
    const end = (): void => round.abort();
    const { signal } = kind.abort;
    signal.addEventListener('abort', end, { once: true });
    // A little earlier for some kinds, so that they are not all read at the same time.
    const timer = watchResyncMs > 0 && setTimeout(end, watchResyncMs * (1 - 0.1 * Math.random()));
    try {
      const connect = (version: string): AsyncIterable<WatchEvent> =>
        this.#connect(run, kind, namespace, version, round.signal);
      for await (const event of watchForever(connect, resourceVersion, round.signal))
        this.#record(run, event);
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', end);
    }
  }

  /** One connection. Watching ends when the server no longer has the kind. */
  async *#connect(
    run: Run,
    kind: WatchedKind,
    namespace: string,
    resourceVersion: string,
    signal: AbortSignal,
  ): AsyncGenerator<WatchEvent, void, undefined> {
    const { labelSelector } = kind.resource;
    const options = { namespace, labelSelector, resourceVersion, allowBookmarks: true, signal };
    try {
      yield* this.#scope.client.watch(kind.resource, options);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND') && !kind.abort.signal.aborted) this.#stopKind(run, kind);
      throw error;
    }
  }

  #stopKind(run: Run, kind: WatchedKind): void {
    kind.abort.abort();
    run.kinds.delete(kindText(kind.resource));
    this.#removeKindExcept(kind.resource, '', new Set());
    this.#logger.info(`Stop watching: ${kindText(kind.resource)} not found`);
    // An extension API server that restarts can also be the reason. Then the kind is still in the discovery.
    sleep(RESTART_DELAY, run.abort.signal).then(
      () => this.#refresh(run),
      () => undefined,
    );
  }

  // -------------------------------------------------------------------------------------------------------------
  // Events

  #record(run: Run, event: WatchEvent): void {
    this.#options.onEvent?.(event);
    if (!isUninteresting(event)) {
      this.#events.push(event);
      const { batchEvents, eventIntervalMs } = this.#settings;
      if (batchEvents) this.#eventTimer ??= setTimeout(() => this.#processSlice(), eventIntervalMs);
      else this.#processEvents();
    }
    if (isCrd(event.object)) this.#applyDefinition(run, event);
    else if (isApiService(event.object)) this.#applyApiService(run, event);
  }

  #dropEvents(): void {
    clearTimeout(this.#eventTimer);
    this.#eventTimer = undefined;
    this.#events = [];
  }

  /** Processes the waiting events, with breaks for other work when there are many. */
  #processSlice(): void {
    this.#processEvents(EVENT_SLICE);
    this.#eventTimer = this.#events.length === 0 ? undefined : setTimeout(() => this.#processSlice());
  }

  #processEvents(limitMs = Number.POSITIVE_INFINITY): void {
    const events = this.#events;
    if (events.length === 0) return;
    const started = performance.now();
    let count = 0;
    let duration = 0;
    try {
      while (count < events.length && duration < limitMs) {
        const event = events[count++];
        if (event) this.#processEvent(event);
        duration = performance.now() - started;
      }
    } finally {
      this.#events = events.slice(count);
    }
    this.#options.onEventsProcessed?.(duration, count);
  }

  #processEvent({ type, object }: WatchEvent): void {
    if (type === 'DELETED') this.#remove(keyText(resourceKeyOf(object)));
    else this.#update(this.#toResource(object));
  }

  #update(resource: Resource): void {
    const before = this.#store.get(resource.key);
    this.#run.found?.add(resource.key);
    this.#store.set(resource);
    this.#options.onResourceUpdated?.(resource, before, this.#store.inNamespace(resource.namespace));
  }

  #remove(key: string): void {
    const before = this.#store.delete(key);
    if (before)
      this.#options.onResourceUpdated?.(undefined, before, this.#store.inNamespace(before.namespace));
  }

  // -------------------------------------------------------------------------------------------------------------
  // New and removed kinds

  #applyDefinition(run: Run, { type, object }: WatchEvent): void {
    const group = getString(object, 'spec', 'group');
    const kind = getString(object, 'spec', 'names', 'kind');
    const versions = type === 'DELETED' ? [] : getArray(object, 'spec', 'versions');
    this.#apiResources = [
      ...this.#apiResources.filter((resource) => resource.group !== group || resource.kind !== kind),
      ...versions.map((version) => ({ group, version: getString(version, 'name'), kind })),
    ];
    void this.#refresh(run);
  }

  /** An extension API server can come up after the first sync. Its kinds are found with a delay then. */
  #applyApiService(run: Run, { type, object }: WatchEvent): void {
    const group = getString(object, 'spec', 'group');
    if (type === 'DELETED') void this.#refresh(run);
    else if (isAvailable(object) && !run.awaitedGroups.has(group)) void this.#awaitGroup(run, group);
  }

  async #awaitGroup(run: Run, group: string): Promise<void> {
    const { signal } = run.abort;
    const isWatched = (): boolean => [...run.kinds.values()].some(({ resource }) => resource.group === group);
    run.awaitedGroups.add(group);
    try {
      for (let attempt = 0, delay = 500; attempt < 9; attempt++, delay *= 1.5) {
        await this.#refresh(run);
        if (group === '' || isWatched()) return;
        await sleep(delay, signal);
      }
      this.#logger.info(
        'Aggregated API group is not served by discovery yet after retries; it will be picked up on the next resync',
        { group },
      );
    } catch {
      // Only the waiting can fail, when the cache is invalidated.
    } finally {
      run.awaitedGroups.delete(group);
    }
  }

  /**
   * Starts to watch new kinds and reads the schema again. Never rejects. Changes that come before a waiting refresh has
   * started share it: an operator brings many definitions at once.
   */
  #refresh(run: Run): Promise<void> {
    if (run.nextRefresh) return run.nextRefresh;
    const refresh = run.refreshing.then(async () => {
      run.nextRefresh = undefined;
      const { signal } = run.abort;
      const attempt = async (message: string, work: () => Promise<void>): Promise<void> => {
        try {
          if (!signal.aborted) await work();
        } catch (error) {
          if (!signal.aborted) this.#logger.error(message, { error: errorMessage(error) });
        }
      };
      await attempt('Failed to start missing watch', () => this.#startMissingKinds(run));
      await attempt('Failed to reload open api schema', () => this.#loadTypes(signal));
    });
    run.refreshing = refresh;
    run.nextRefresh = refresh;
    return refresh;
  }

  async #startMissingKinds(run: Run): Promise<void> {
    const { signal } = run.abort;
    const { filter } = this.#scope;
    const resources = await context(
      'failed to get APIResources',
      this.#discovery.watchableResources({ preferred: true, ...(filter ? { filter } : {}), signal }),
    );
    throwIfAborted(signal);
    const missing = resources.filter((resource) => !run.kinds.has(kindText(resource)));
    await mapConcurrent(missing, PARALLEL_READS, (resource) =>
      this.#startMissingKind(run, this.#addKind(run, resource)),
    );
    this.#keepKinds(new Set(resources.map(kindText)));
  }

  /** Unlike in a sync, errors do not matter here: the watch tries again. */
  async #startMissingKind(run: Run, kind: WatchedKind): Promise<void> {
    const { signal } = kind.abort;
    const namespaces = this.#namespacesFor(kind.resource);
    let restricted = 0;
    for (const namespace of namespaces) {
      let version = '';
      try {
        version = await this.#reload(kind.resource, namespace, signal);
      } catch (error) {
        throwIfAborted(signal);
        if (this.#isRestricted(error) && !(await this.#isAllowed(kind.resource, error, signal))) {
          restricted++;
          continue;
        }
      }
      void this.#watch(run, kind, namespace, version);
    }
    if (restricted > 0 && restricted === namespaces.length) this.#removeKind(run, kind);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Live objects of an application

  /**
   * The live objects without owner that the application with this instance name tracks, and the live counterparts of
   * `targets`, by key. Counterparts have the API version of the target. Objects whose manifest is not kept, or whose
   * kind is not watched, are read from the API server.
   */
  async getManagedLiveObjects(
    targets: readonly KubernetesObject[],
    instanceName: string,
    signal?: AbortSignal,
  ): Promise<Map<string, KubernetesObject>> {
    for (const target of targets) this.#checkNamespace(target);
    // The answer must not lack what has arrived already, such as the results of a sync.
    this.#processEvents(EVENT_SLICE);
    const result = new Map<string, KubernetesObject>();
    for (const { key, owners, manifest } of this.#store.ofApplication(instanceName))
      if (manifest && owners.length === 0) result.set(key, manifest);
    try {
      await mapConcurrent(targets, PARALLEL_READS, async (target) => {
        const key = keyText(resourceKeyOf(target));
        const live = await this.#findLive(target, result.get(key), signal);
        if (live) result.set(key, live);
      });
    } catch (error) {
      throw wrap('failed to get managed objects', error);
    }
    return result;
  }

  #checkNamespace(target: KubernetesObject): void {
    const { namespaces = [], clusterResources = false } = this.#scope;
    if (namespaces.length === 0) return;
    const namespace = namespaceOf(target);
    const kind = getString(target, 'kind');
    const name = JSON.stringify(nameOf(target));
    if (namespace === '' && !clusterResources)
      throw new ArgoError(
        'FAILED_PRECONDITION',
        `cluster level ${kind} ${name} can not be managed when in namespaced mode`,
      );
    if (namespace !== '' && !namespaces.includes(namespace))
      throw new ArgoError(
        'FAILED_PRECONDITION',
        `namespace ${JSON.stringify(namespace)} for ${kind} ${name} is not managed`,
      );
  }

  /** The live counterpart of a target in the version of the target; `undefined` when there is none. */
  async #findLive(
    target: KubernetesObject,
    managed: KubernetesObject | undefined,
    signal: AbortSignal | undefined,
  ): Promise<KubernetesObject | undefined> {
    const cached = this.#store.get(keyText(resourceKeyOf(target)));
    const manifest = managed ?? cached?.manifest;
    if (manifest && manifest.apiVersion === target.apiVersion) return manifest;
    if (!manifest && !cached && this.#run.kinds.has(kindText(gvkOf(target)))) return undefined;
    try {
      return await this.#operations.get(gvkOf(target), nameOf(target), namespaceOf(target), signal);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return undefined;
      throw wrap('unexpected error getting managed object', error);
    }
  }
}

function newRun(): Run {
  return {
    abort: new AbortController(),
    kinds: new Map(),
    found: new Set(),
    awaitedGroups: new Set(),
    refreshing: Promise.resolve(),
    nextRefresh: undefined,
  };
}

function stop(run: Run): void {
  run.abort.abort();
  for (const { abort } of run.kinds.values()) abort.abort();
}

const toGvk = ({ group, version, kind }: GroupVersionKind): GroupVersionKind => ({ group, version, kind });

/** Puts a text in front of the errors of some work; errors of the API server stay such. */
async function context<T>(prefix: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw wrap(prefix, error);
  }
}

/** Waits for work that others wait for too; aborting the signal only ends the waiting. */
async function abortable(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work;
  let onAbort = (): void => undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  await Promise.race([work, aborted]);
  signal.removeEventListener('abort', onAbort);
}

/** Endpoints change all the time, and nothing depends on what they say. */
function isUninteresting({ type, object }: WatchEvent): boolean {
  const { group, kind } = gvkOf(object);
  return type === 'MODIFIED' && group === '' && kind === 'Endpoints';
}

function isApiService(object: KubernetesObject): boolean {
  const { group, kind } = gvkOf(object);
  return group === 'apiregistration.k8s.io' && kind === 'APIService';
}

function isAvailable(apiService: KubernetesObject): boolean {
  const conditions = getArray(apiService, 'status', 'conditions');
  const condition = conditions.find((item) => getString(item, 'type') === 'Available');
  return getString(condition, 'status') === 'True';
}
