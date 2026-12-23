/** Keeps the number of a controller up to date when the controllers find out by themselves who does what. */
import type { KubeClient } from '../cluster/client.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { own } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { kubeObjectSource } from '../settings/kube-source.ts';
import { claimShard } from './shard-mapping.ts';
import type { ClusterSharding } from './sharding.ts';

const DEPLOYMENTS = { group: 'apps', version: 'v1', name: 'deployments', namespaced: true };

/** Heartbeats that may be missing before another controller takes over. */
const MISSED_HEARTBEATS = 3;

/** Options of {@link ShardKeeper}. */
export interface ShardKeeperOptions {
  client: KubeClient;
  namespace: string;
  /** Deployment of the controllers; its replicas share the work. */
  deployment: string;
  hostname: string;
  /** The number that this controller must have; by default it takes a free one. */
  shard?: number | undefined;
  heartbeatMs: number;
  logger?: Logger | undefined;
}

/** Reads the number of controllers from their Deployment, and claims a shard in a ConfigMap that all of them share. */
export class ShardKeeper {
  readonly #options: ShardKeeperOptions;
  readonly #logger: Logger;
  #failure: ArgoError | undefined;

  constructor(options: ShardKeeperOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Throws when the last heartbeat has failed. */
  readonly checkHealth = (): void => {
    if (this.#failure) throw this.#failure;
  };

  /** Finds the number of this controller. */
  async claim(signal?: AbortSignal): Promise<{ shard: number; replicas: number }> {
    const { client, namespace, hostname, shard: wanted, heartbeatMs } = this.#options;
    const replicas = await this.#countReplicas(signal);
    const shard = await claimShard(kubeObjectSource(client, namespace), {
      replicas,
      hostname,
      shard: wanted,
      timeoutMs: heartbeatMs * MISSED_HEARTBEATS,
    });
    if (shard === undefined) this.#logger.warn('All shards are taken, so this controller has nothing to do');
    return { shard: shard ?? -1, replicas };
  }

  async #countReplicas(signal: AbortSignal | undefined): Promise<number> {
    const { client, namespace, deployment } = this.#options;
    const object = await client.get(DEPLOYMENTS, deployment, { namespace, signal });
    const replicas = own(object.spec, 'replicas');
    if (typeof replicas === 'number' && replicas > 0) return replicas;
    throw new ArgoError(
      'FAILED_PRECONDITION',
      `the number of replicas of deployment ${deployment} is not set or not greater than 0`,
    );
  }

  /** Tells the others that this controller is still there. Returns true when its share of the work has changed. */
  async renew(sharding: ClusterSharding, signal?: AbortSignal): Promise<boolean> {
    try {
      const { shard, replicas } = await this.claim(signal);
      this.#failure = undefined;
      if (!sharding.assign(shard, replicas)) return false;
      this.#logger.info(`This controller has shard ${sharding.shard} of ${replicas} now`);
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      this.#failure = new ArgoError(
        'UNAVAILABLE',
        `error while updating the heartbeat in the shard mapping: ${errorMessage(error)}`,
        { cause: error },
      );
      this.#logger.warn(this.#failure.message);
      return false;
    }
  }
}
