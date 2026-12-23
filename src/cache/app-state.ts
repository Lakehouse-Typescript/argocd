/** What the controller has found out about applications, clusters and repositories, for the API server to show. */
import type {
  ApplicationTree,
  ClusterInfo,
  ConnectionState,
  ResourceDiff,
  ResourceNode,
} from '../api/types.ts';
import type { AppStateCache } from '../controller/ports.ts';
import { ArgoError } from '../errors.ts';
import { compareStrings, isObject, stringifyJson } from '../json/index.ts';
import { type Cache, versionedCache, versionedKey } from './cache.ts';
import type { PubSub } from './pub-sub.ts';
import { TwoLevelCache } from './two-level.ts';

/** Options of {@link StoredAppState}. */
export interface StoredAppStateOptions {
  readonly cache: Cache;
  readonly pubSub: PubSub;
  /** Lifetime of what belongs to an application; one hour by default. */
  readonly appStateTtlMs?: number;
  /** Lifetime of the results of connecting to repositories; one hour by default. */
  readonly connectionStateTtlMs?: number;
  /**
   * Nodes in each part of a resource tree, so that a small change of a large tree writes only one part; 0, the default,
   * stores trees in one piece.
   */
  readonly treeShardSize?: number;
}

const CLUSTER_INFO_TTL_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
/** The parts of a tree with a million nodes when each part has ten. */
const MAX_TREE_SHARDS = 100_000;

const managedResourcesKey = (instanceName: string): string => `app|managed-resources|${instanceName}`;
const treeKey = (instanceName: string, shard: number): string =>
  `app|resources-tree|${instanceName}${shard > 0 ? `|${shard}` : ''}`;
const clusterInfoKey = (server: string): string => `cluster|info|${server}`;
const connectionStateKey = (repo: string, project: string): string =>
  `repo|${repo}|${project}|connection-state`;

/** Keeps the state in a {@link Cache} under the names and in the format of the original. */
export class StoredAppState implements AppStateCache {
  readonly #options: Required<StoredAppStateOptions>;
  readonly #cache: Cache;

  constructor(options: StoredAppStateOptions) {
    this.#options = {
      appStateTtlMs: HOUR_MS,
      connectionStateTtlMs: HOUR_MS,
      treeShardSize: 0,
      ...options,
    };
    this.#cache = versionedCache(options.cache);
  }

  // Applications

  async getManagedResources(instanceName: string): Promise<ResourceDiff[] | undefined> {
    const text = await this.#cache.get(managedResourcesKey(instanceName));
    return text === undefined ? undefined : readList<ResourceDiff>(text);
  }

  /** Stores the resources, or deletes them when there are none given. */
  async setManagedResources(
    instanceName: string,
    resources: readonly ResourceDiff[] | undefined,
  ): Promise<void> {
    const key = managedResourcesKey(instanceName);
    if (!resources) await this.#cache.delete(key);
    else await this.#cache.set(key, stringifyJson(sortByName(resources)), this.#options.appStateTtlMs);
  }

  /** The tree; `undefined` also when a part of it is missing. */
  async getResourcesTree(instanceName: string): Promise<ApplicationTree | undefined> {
    const first = await this.#getTreeShard(instanceName, 0);
    const count = first?.shardsCount ?? 0;
    if (!first || count <= 1) return first;
    if (count > MAX_TREE_SHARDS) throw new ArgoError('INTERNAL', `a resource tree has ${count} parts`);
    const others = await Promise.all(
      Array.from({ length: count - 1 }, (_, index) => this.#getTreeShard(instanceName, index + 1)),
    );
    const shards: ApplicationTree[] = [first];
    for (const shard of others) {
      if (!shard) return undefined;
      shards.push(shard);
    }
    return withoutEmptyLists({ ...first, ...mergeTrees(shards) });
  }

  async #getTreeShard(instanceName: string, shard: number): Promise<ApplicationTree | undefined> {
    const text = await this.#cache.get(treeKey(instanceName, shard));
    return text === undefined ? undefined : readObject<ApplicationTree>(text);
  }

  /** Stores the tree, or deletes it when there is none given, and tells everybody who follows the application. */
  async setResourcesTree(instanceName: string, tree: ApplicationTree | undefined): Promise<void> {
    if (!tree) {
      await this.#cache.delete(treeKey(instanceName, 0));
    } else {
      const [first, ...others] = splitTree(tree, this.#options.treeShardSize);
      const store = (shard: ApplicationTree | undefined, index: number): Promise<void> =>
        this.#cache.set(treeKey(instanceName, index), stringifyJson(shard), this.#options.appStateTtlMs);
      // The first part goes last: it tells how many there are, and by then they are there.
      await Promise.all(others.map((shard, index) => store(shard, index + 1)));
      await store(first, 0);
    }
    await this.#options.pubSub.publish(this.#channel(instanceName), '');
  }

  invalidate(instanceName: string): void {
    const { cache } = this.#options;
    if (!(cache instanceof TwoLevelCache)) return;
    const firstKey = versionedKey(treeKey(instanceName, 0));
    const first = cache.getLocal(firstKey);
    const count = first === undefined ? 0 : (readObject<ApplicationTree>(first).shardsCount ?? 0);
    for (let shard = 1; shard < count; shard++)
      cache.invalidateLocal(versionedKey(treeKey(instanceName, shard)));
    cache.invalidateLocal(firstKey);
    cache.invalidateLocal(versionedKey(managedResourcesKey(instanceName)));
  }

  #channel(instanceName: string): string {
    return versionedKey(managedResourcesKey(instanceName));
  }

  /**
   * Calls back after every change of an application's tree and resources until the signal aborts. Changes that come
   * while the callback works lead to one more call. It is also called when messages may have been lost together with a
   * connection. Rejects when the callback does.
   */
  async onManagedResourcesChanged(
    instanceName: string,
    callback: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const failed = new AbortController();
    const stop = AbortSignal.any([signal, failed.signal]);
    let isChanged = false;
    let working: Promise<void> | undefined;
    const work = async (): Promise<void> => {
      while (isChanged && !stop.aborted) {
        isChanged = false;
        await callback();
      }
      // In the same moment as the last check, so that no change gets lost in between.
      working = undefined;
    };
    const onChange = (): void => {
      isChanged = true;
      working ??= work().catch((error: unknown) => failed.abort(error));
    };
    let isFirst = true;
    const onSubscribed = (): void => {
      if (!isFirst) onChange();
      isFirst = false;
    };
    await this.#options.pubSub.subscribe(this.#channel(instanceName), onChange, stop, onSubscribed);
    await working;
    if (failed.signal.aborted) throw failed.signal.reason;
  }

  // Clusters

  /** What the controller knows about a cluster; it writes this often, so the answer ends with the controller. */
  async getClusterInfo(server: string): Promise<ClusterInfo | undefined> {
    const text = await this.#cache.get(clusterInfoKey(server));
    return text === undefined ? undefined : readObject<ClusterInfo>(text);
  }

  /** Stores the information for 10 minutes, or deletes it when there is none given. */
  async setClusterInfo(server: string, info: ClusterInfo | undefined): Promise<void> {
    await this.#setOrDelete(clusterInfoKey(server), info, CLUSTER_INFO_TTL_MS);
  }

  // Repositories

  /** How the last attempt to connect to a repository went. */
  async getRepoConnectionState(repo: string, project: string): Promise<ConnectionState | undefined> {
    const text = await this.#cache.get(connectionStateKey(repo, project));
    return text === undefined ? undefined : readObject<ConnectionState>(text);
  }

  /** Stores the outcome of an attempt, or deletes it when there is none given. */
  async setRepoConnectionState(
    repo: string,
    project: string,
    state: ConnectionState | undefined,
  ): Promise<void> {
    await this.#setOrDelete(connectionStateKey(repo, project), state, this.#options.connectionStateTtlMs);
  }

  async #setOrDelete(key: string, value: object | undefined, ttlMs: number): Promise<void> {
    if (value) await this.#cache.set(key, stringifyJson(value), ttlMs);
    else await this.#cache.delete(key);
  }
}

// JSON

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ArgoError('INTERNAL', 'failed to decode cached data', { cause: error });
  }
}

/** Go writes `null` for an empty list and accepts it for an empty object. */
function readList<T>(text: string): T[] {
  const value = readJson(text) ?? [];
  if (Array.isArray(value)) return value as T[];
  throw new ArgoError('INTERNAL', 'failed to decode cached data: expected a list');
}

function readObject<T extends object>(text: string): T {
  const value = readJson(text) ?? {};
  if (isObject(value)) return value as T;
  throw new ArgoError('INTERNAL', 'failed to decode cached data: expected an object');
}

// Trees

const fullName = ({
  group = '',
  kind = '',
  namespace = '',
  name = '',
}: ResourceNode | ResourceDiff): string => `${group}/${kind}/${namespace}/${name}`;

/** A sorted copy, so that the same state always gives the same text. */
function sortBy<T>(items: readonly T[], nameOf: (item: T) => string): T[] {
  const named = items.map((item) => ({ name: nameOf(item), item }));
  return named.sort((a, b) => compareStrings(a.name, b.name)).map(({ item }) => item);
}

const sortByName = <T extends ResourceNode | ResourceDiff>(items: readonly T[]): T[] =>
  sortBy(items, fullName);

type TreeLists = Required<Pick<ApplicationTree, 'nodes' | 'orphanedNodes' | 'hosts'>>;

const mergeTrees = (trees: readonly ApplicationTree[]): TreeLists => ({
  nodes: sortByName(trees.flatMap(({ nodes }) => nodes ?? [])),
  orphanedNodes: sortByName(trees.flatMap(({ orphanedNodes }) => orphanedNodes ?? [])),
  hosts: sortBy(
    trees.flatMap(({ hosts }) => hosts ?? []),
    ({ name = '' }) => name,
  ),
});

/** Splits a tree into parts with `size` nodes and hosts each. The first part knows how many there are. */
function splitTree(tree: ApplicationTree, size: number): ApplicationTree[] {
  const { nodes, orphanedNodes, hosts } = mergeTrees([tree]);
  const total = nodes.length + orphanedNodes.length + hosts.length;
  if (size === 0) return [withoutEmptyLists({ ...tree, nodes, orphanedNodes, hosts })];
  const shards: ApplicationTree[] = [];
  for (let start = 0; start < total || start === 0; start += size) {
    const slice = <T>(items: readonly T[], offset: number): T[] =>
      items.slice(Math.max(start - offset, 0), Math.max(start + size - offset, 0));
    shards.push(
      withoutEmptyLists({
        nodes: slice(nodes, 0),
        orphanedNodes: slice(orphanedNodes, nodes.length),
        hosts: slice(hosts, nodes.length + orphanedNodes.length),
      }),
    );
  }
  if (shards[0] && total > 0) shards[0].shardsCount = shards.length;
  return shards;
}

const withoutEmptyLists = (tree: ApplicationTree): ApplicationTree =>
  Object.fromEntries(Object.entries(tree).filter(([, value]) => !Array.isArray(value) || value.length > 0));
