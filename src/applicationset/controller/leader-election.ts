/** Lets one of several replicas work, by means of a lease that they share with the original. */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { sleep } from '../../async.ts';
import { hasReason } from '../../cluster/api-error.ts';
import type { ResourceType } from '../../cluster/client.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { equalJson, getNumber, getObject, getString } from '../../json/index.ts';
import type { KubernetesObject } from '../../kube/types.ts';
import type { Logger } from '../../log.ts';
import type { KubernetesApi } from '../ports.ts';

const LEASES: ResourceType = { group: 'coordination.k8s.io', version: 'v1', name: 'leases' };

/** The name of the original, so that replicas of both do not work at the same time. */
const LEASE_NAME = '58ac56fa.applicationsets.argoproj.io';

/** Others may take over when they have not seen a change for this time. */
const LEASE_DURATION_MS = 15_000;
/** The leader stops when it has not been able to renew the lease for this time. It is shorter, so that two never work at once. */
const RENEW_DEADLINE_MS = 10_000;
const RETRY_PERIOD_MS = 2000;
/** One slow request must not cost the lease. */
const REQUEST_TIMEOUT_MS = 5000;

/** Options of {@link LeaderElection}. */
export interface LeaderElectionOptions {
  kube: Pick<KubernetesApi, 'get' | 'create' | 'update'>;
  namespace: string;
  logger: Logger;
  /** How much faster than usual everything happens, for tests. */
  speed?: number;
}

/** Takes part in the election of a leader as client-go does. */
export class LeaderElection {
  readonly #options: LeaderElectionOptions;
  /** Tells this process from all others. */
  readonly identity = `${hostname()}_${randomUUID()}`;
  /** The lease as it was seen last, and when it changed according to the clock of this process. */
  #lease: KubernetesObject | undefined;
  #changedAt = 0;

  constructor(options: LeaderElectionOptions) {
    this.#options = options;
  }

  /** True while the lease names this process and has not run out. */
  get isLeader(): boolean {
    return this.#holder === this.identity && this.#isValid;
  }

  get #holder(): string {
    return getString(this.#lease, 'spec', 'holderIdentity');
  }

  get #isValid(): boolean {
    const seconds = getNumber(this.#lease, 'spec', 'leaseDurationSeconds') ?? 0;
    return performance.now() < this.#changedAt + this.#time(seconds * 1000);
  }

  #time(milliseconds: number): number {
    return milliseconds / (this.#options.speed ?? 1);
  }

  /**
   * Waits until this process is the leader and then calls `work`. Throws UNAVAILABLE when it cannot keep the lease; the
   * process should end then. The signal of `work` is aborted in both cases.
   */
  async lead(work: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    const { logger, namespace } = this.#options;
    const lock = `${namespace}/${LEASE_NAME}`;
    logger.info(`Attempting to acquire leader lease ${lock}...`);
    while (!(await this.#acquireOrRenew(signal))) {
      if (!(await this.#pause(RETRY_PERIOD_MS * (1 + Math.random() * 1.2), signal))) return;
    }
    logger.info(`Successfully acquired lease ${lock}`);
    const stop = new AbortController();
    const both = AbortSignal.any([signal, stop.signal]);
    // Whatever ends first, ends the other one too.
    const keeping = this.#keep(both).finally(() => stop.abort());
    const [kept, worked] = await Promise.allSettled([keeping, work(both).finally(() => stop.abort())]);
    if (kept.status === 'rejected') throw kept.reason;
    if (worked.status === 'rejected') throw worked.reason;
  }

  /** Renews the lease until the signal is aborted. Throws UNAVAILABLE when that is not possible. */
  async #keep(signal: AbortSignal): Promise<void> {
    let deadline = this.#deadline();
    while (await this.#pause(RETRY_PERIOD_MS, AbortSignal.any([signal, deadline]))) {
      if (await this.#acquireOrRenew(AbortSignal.any([signal, deadline]))) deadline = this.#deadline();
    }
    if (!signal.aborted) throw new ArgoError('UNAVAILABLE', 'leader election lost');
  }

  #deadline(): AbortSignal {
    return AbortSignal.timeout(Math.trunc(this.#time(RENEW_DEADLINE_MS)));
  }

  /** Returns false when the signal is aborted. */
  async #pause(milliseconds: number, signal: AbortSignal): Promise<boolean> {
    await sleep(this.#time(milliseconds), signal).catch(() => undefined);
    return !signal.aborted;
  }

  async #acquireOrRenew(signal: AbortSignal): Promise<boolean> {
    try {
      return await this.#attempt(AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
    } catch (error) {
      if (!signal.aborted) this.#options.logger.error(`Failed to update lease: ${errorMessage(error)}`);
      return false;
    }
  }

  async #attempt(signal: AbortSignal): Promise<boolean> {
    const { kube, namespace } = this.#options;
    if (this.isLeader) {
      try {
        await this.#write(signal);
        return true;
      } catch (error) {
        // Somebody may have edited or deleted the lease, which does not end the leadership.
        if (!hasReason(error, 'Conflict', 'NotFound')) throw error;
      }
    }
    let lease: KubernetesObject;
    try {
      lease = await kube.get(LEASES, LEASE_NAME, { namespace, signal });
    } catch (error) {
      if (!hasReason(error, 'NotFound')) throw error;
      const spec = this.#spec(undefined);
      const metadata = { name: LEASE_NAME, namespace };
      const object = { apiVersion: 'coordination.k8s.io/v1', kind: 'Lease', metadata, spec };
      this.#observe(await kube.create(LEASES, object, { namespace, signal }));
      return true;
    }
    if (equalJson(getObject(lease, 'spec') ?? {}, getObject(this.#lease, 'spec') ?? {})) this.#lease = lease;
    else this.#observe(lease);
    if (this.#holder !== '' && this.#holder !== this.identity && this.#isValid) return false;
    await this.#write(signal);
    return true;
  }

  async #write(signal: AbortSignal): Promise<void> {
    const { kube, namespace } = this.#options;
    const object = { ...this.#lease, spec: this.#spec(this.#lease) };
    this.#observe(await kube.update(LEASES, object, { namespace, signal }));
  }

  #observe(lease: KubernetesObject): void {
    this.#lease = lease;
    this.#changedAt = performance.now();
  }

  /** The lease in the hands of this process. */
  #spec(before: KubernetesObject | undefined): object {
    // Kubernetes wants microseconds.
    const now = new Date().toISOString().replace('Z', '000Z');
    const isMine = this.#holder === this.identity;
    const transitions = getNumber(before, 'spec', 'leaseTransitions') ?? 0;
    return {
      holderIdentity: this.identity,
      leaseDurationSeconds: LEASE_DURATION_MS / 1000,
      acquireTime: (isMine && getString(before, 'spec', 'acquireTime')) || now,
      renewTime: now,
      leaseTransitions: isMine || !before ? transitions : transitions + 1,
    };
  }
}
