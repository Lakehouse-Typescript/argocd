/** Decides which clusters a controller looks after when several controllers share the work. */
import { createHash } from 'node:crypto';
import type { Application, Cluster } from '../api/types.ts';
import { storeKey } from '../application/store.ts';
import { compareStrings } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isReconcileSkipped } from './skip.ts';

/** How clusters are spread over the controllers. */
export const SHARDING_ALGORITHMS = ['legacy', 'round-robin', 'consistent-hashing'] as const;

/**
 * - `legacy`: by a hash of the cluster's id, which may give some controllers more clusters than others
 * - `round-robin`: evenly, but a new cluster may move many others
 * - `consistent-hashing`: by the number of applications, moving few clusters when something changes
 */
export type ShardingAlgorithm = (typeof SHARDING_ALGORITHMS)[number];

/** Options of {@link ClusterSharding}. */
export interface ClusterShardingOptions {
  /** Number of this controller, starting with 0. */
  shard?: number;
  /** Number of all controllers. */
  replicas?: number;
  algorithm?: ShardingAlgorithm;
  logger?: Logger;
}

/** A cluster with the UID of its secret, which is empty for the cluster that Argo CD runs in. */
export interface IdentifiedCluster {
  id: string;
  cluster: Cluster;
}

/** Knows all clusters and applications, and which of the clusters belong to this controller. */
export class ClusterSharding {
  readonly #algorithm: ShardingAlgorithm;
  readonly #logger: Logger;
  readonly #clusters = new Map<string, IdentifiedCluster>();
  /** Servers of the destinations of applications, by the key of the application. */
  readonly #destinations = new Map<string, string>();
  #shard: number;
  #replicas: number;
  #shards: ReadonlyMap<string, number> | undefined;

  constructor(options: ClusterShardingOptions = {}) {
    const { shard = 0, replicas = 1, algorithm = 'legacy', logger = silentLogger } = options;
    this.#replicas = replicas;
    this.#shard = replicas > 1 ? shard : 0;
    this.#algorithm = algorithm;
    this.#logger = logger;
  }

  /** Number of this controller. */
  get shard(): number {
    return this.#shard;
  }

  /** Number of all controllers. */
  get replicas(): number {
    return this.#replicas;
  }

  /** Takes over a new number of this controller, or of all of them. Returns false when nothing changes. */
  assign(shard: number, replicas = this.#replicas): boolean {
    const next = replicas > 1 ? shard : 0;
    if (next === this.#shard && replicas === this.#replicas) return false;
    this.#shard = next;
    this.#replicas = replicas;
    this.#shards = undefined;
    return true;
  }

  /** Adds a cluster or takes over its changes. */
  setCluster(entry: IdentifiedCluster): void {
    const { id, cluster } = entry;
    const known = this.#clusters.get(cluster.server);
    this.#clusters.set(cluster.server, entry);
    if (known?.id !== id || known.cluster.shard !== cluster.shard) this.#shards = undefined;
  }

  deleteCluster(server: string): void {
    if (this.#clusters.delete(server)) this.#shards = undefined;
  }

  /** Adds an application or takes over its changes. */
  setApplication(application: Application): void {
    const key = storeKey(application);
    const isKnown = this.#destinations.has(key);
    this.#destinations.set(key, application.spec.destination.server ?? '');
    // Clusters do not move when an application only changes its cluster.
    if (!isKnown && this.#algorithm === 'consistent-hashing') this.#shards = undefined;
  }

  deleteApplication(application: Application): void {
    if (this.#destinations.delete(storeKey(application)) && this.#algorithm === 'consistent-hashing')
      this.#shards = undefined;
  }

  /** The number of the controller for each cluster, by server. */
  get distribution(): ReadonlyMap<string, number> {
    if (this.#shards) return this.#shards;
    const clusters = [...this.#clusters.values()];
    const applications = new Map<string, number>();
    for (const server of this.#destinations.values())
      applications.set(server, (applications.get(server) ?? 0) + 1);
    this.#shards = distributeClusters(clusters, applications, this.#replicas, this.#algorithm);
    for (const { cluster } of clusters)
      if (cluster.shard !== undefined && cluster.shard >= this.#replicas)
        this.#logger.warn(
          `Specified cluster shard (${cluster.shard}) for cluster: ${cluster.name} is greater than the number of available shard. Assigning automatically.`,
        );
    this.#logger.debug('Assigned clusters to shards', Object.fromEntries(this.#shards));
    return this.#shards;
  }

  /**
   * True when this controller looks after a cluster. Applications whose cluster cannot be found (`undefined`) belong
   * to the first controller.
   */
  isManaged(cluster: Cluster | undefined): boolean {
    if (!cluster) return this.#shard === 0;
    if (isReconcileSkipped(cluster)) return false;
    return (this.distribution.get(cluster.server) ?? 0) === this.#shard;
  }

  /** Like {@link isManaged} for the server of a cluster, or `undefined` when there is no such cluster. */
  isManagedServer(server: string): boolean | undefined {
    const known = this.#clusters.get(server);
    return known && this.isManaged(known.cluster);
  }
}

/** Assigns clusters to controllers. `applications` has the number of applications by server. */
export function distributeClusters(
  clusters: readonly IdentifiedCluster[],
  applications: ReadonlyMap<string, number>,
  replicas: number,
  algorithm: ShardingAlgorithm,
): Map<string, number> {
  const sorted = [...clusters].sort((a, b) => compareStrings(a.id, b.id));
  const automatic = replicas > 1 ? ALGORITHMS[algorithm](sorted, applications, replicas) : () => 0;
  return new Map(
    sorted.map((entry, index) => {
      const { server, shard } = entry.cluster;
      // A number that no controller has would leave the cluster alone.
      if (shard !== undefined) return [server, shard < replicas ? shard : 0];
      return [server, automatic(entry, index)];
    }),
  );
}

type Assignment = (entry: IdentifiedCluster, index: number) => number;

const ALGORITHMS: Record<
  ShardingAlgorithm,
  (
    sorted: readonly IdentifiedCluster[],
    applications: ReadonlyMap<string, number>,
    replicas: number,
  ) => Assignment
> = {
  legacy:
    (_sorted, _applications, replicas) =>
    ({ id }) =>
      id ? fnv32a(id) % replicas : 0,
  'round-robin': (_sorted, _applications, replicas) => (_entry, index) => index % replicas,
  'consistent-hashing': (sorted, applications, replicas) => {
    const ring = new HashRing(replicas);
    const shards = new Map(
      sorted.map(({ id, cluster }) => [id, ring.assign(id, applications.get(cluster.server) ?? 0)]),
    );
    return ({ id }) => shards.get(id) ?? 0;
  },
};

function fnv32a(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text)) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

/** Points that every controller has on the ring. */
const POINTS = 1000;
/** How much more than the average a controller may have to do. */
const CAPACITY_FACTOR = 1.25;

const hashOf = (text: string): bigint => createHash('blake2b512').update(text).digest().readBigUInt64LE();

/** Consistent hashing with bounded loads. */
class HashRing {
  readonly #points: { hash: bigint; shard: number }[] = [];
  readonly #loads: number[];
  #total = 0;

  constructor(shards: number) {
    this.#loads = Array<number>(shards).fill(0);
    for (let shard = 0; shard < shards; shard++)
      for (let point = 0; point < POINTS; point++)
        this.#points.push({ hash: hashOf(`${shard}${point}`), shard });
    this.#points.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  }

  /** Finds the next shard with room and adds the load to it. */
  assign(key: string, load: number): number {
    const hash = hashOf(key);
    const average = Math.floor((this.#total + 1) / this.#loads.length) || 1;
    const limit = Math.ceil(average * CAPACITY_FACTOR);
    const start = this.#points.findIndex((point) => point.hash > hash);
    for (let step = 0; step < this.#points.length; step++) {
      const { shard } = this.#points[(Math.max(start, 0) + step) % this.#points.length]!;
      if (this.#loads[shard]! >= limit) continue;
      this.#loads[shard]! += load;
      this.#total += load;
      return shard;
    }
    return 0; // Not reached: at least one shard has no more than the average.
  }
}
