/** The queues of the controller. */
import type { Logger } from '../log.ts';
import type { WorkQueueMetrics } from '../metrics/work-queue.ts';
import type { Scheduler } from './reconciler.ts';
import { REFRESH_LEVEL, type RefreshLevel } from './refresh.ts';
import { type QueueLimits, WorkQueue } from './work-queue.ts';

/** Options of {@link ControllerQueues}. */
export interface ControllerQueuesOptions {
  limits?: Partial<QueueLimits> | undefined;
  metrics?: WorkQueueMetrics | undefined;
  logger?: Logger | undefined;
}

/** Holds what the controller has to do. Keys are `namespace/name` unless noted otherwise. */
export class ControllerQueues implements Scheduler {
  readonly refreshes: WorkQueue;
  readonly operations: WorkQueue;
  readonly projects: WorkQueue;
  /** Refreshes with a level that are due later, as `namespace/name/level`. */
  readonly comparisons: WorkQueue;
  /** Applications that may have to be hydrated. */
  readonly hydrationChecks: WorkQueue;
  /** Groups of applications to hydrate, by a key of the hydrator. */
  readonly hydrations: WorkQueue;
  readonly #requests = new Map<string, RefreshLevel>();

  constructor({ limits, metrics, logger }: ControllerQueuesOptions = {}) {
    const create = (name: string): WorkQueue => {
      const queue = new WorkQueue({ limits, observer: metrics?.observer(name), logger });
      metrics?.watch(name, queue);
      return queue;
    };
    this.refreshes = create('app_reconciliation_queue');
    this.operations = create('app_operation_processing_queue');
    this.projects = create('project_reconciliation_queue');
    this.comparisons = new WorkQueue({ limits, logger });
    this.hydrationChecks = create('app_hydration_queue');
    this.hydrations = create('manifest_hydration_queue');
  }

  requestRefresh(key: string, level?: RefreshLevel, afterMs?: number): void {
    if (level !== undefined) {
      if (afterMs !== undefined) {
        this.comparisons.addAfter(`${key}/${level}`, afterMs);
        return;
      }
      this.#requests.set(key, Math.max(level, this.#requests.get(key) ?? level) as RefreshLevel);
    }
    if (afterMs === undefined) this.refreshes.addRateLimited(key);
    else this.refreshes.addAfter(key, afterMs);
  }

  /** Requests the refresh that a key of {@link comparisons} stands for. */
  startComparison(comparison: string): void {
    const end = comparison.lastIndexOf('/');
    const level = Object.values(REFRESH_LEVEL).find((known) => String(known) === comparison.slice(end + 1));
    if (level !== undefined) this.requestRefresh(comparison.slice(0, end), level);
  }

  takeRequest(key: string): RefreshLevel | undefined {
    const level = this.#requests.get(key);
    this.#requests.delete(key);
    return level;
  }

  /** Drops what was asked for about an application that is gone. */
  forget(key: string): void {
    this.#requests.delete(key);
  }

  enqueueOperation(key: string, afterMs?: number): void {
    if (afterMs === undefined) this.operations.addRateLimited(key);
    else this.operations.addAfter(key, afterMs);
  }

  enqueueProject(key: string, afterMs?: number): void {
    if (afterMs === undefined) this.projects.addRateLimited(key);
    else this.projects.addAfter(key, afterMs);
  }
}
