/** Metrics of work queues, with the names that controllers of Kubernetes use. */
import type { QueueObserver, WorkQueue } from '../controller/work-queue.ts';
import type { MetricsRegistry, Sample } from './registry.ts';

/** From 10 nanoseconds to 1000 seconds. */
const BUCKETS: readonly number[] = Array.from({ length: 12 }, (_, index) => Number(`1e${index - 8}`));

/** The metrics of all queues of a process. */
export class WorkQueueMetrics {
  readonly #queues = new Map<string, Pick<WorkQueue, 'size' | 'workTimes'>>();
  /** Creates what the queue with a name reports to. */
  readonly observer: (name: string) => QueueObserver;

  constructor(registry: MetricsRegistry) {
    const describe = (name: string, help: string, labels = ['name', 'controller']) => ({
      name: `workqueue_${name}`,
      help,
      labels,
    });
    const adds = registry.counter(describe('adds_total', 'Total number of adds handled by workqueue'));
    const retries = registry.counter(
      describe(
        'retries_total',
        'Total number of items added to the workqueue with a non-zero delay (rate-limited requeues, explicit RequeueAfter or AddAfter calls)',
      ),
    );
    const waited = registry.histogram(
      describe(
        'queue_duration_seconds',
        'How long in seconds an item stays in workqueue before being requested',
      ),
      BUCKETS,
    );
    const worked = registry.histogram(
      describe('work_duration_seconds', 'How long in seconds processing an item from workqueue takes.'),
      BUCKETS,
    );
    registry.collector(
      describe('depth', 'Current depth of workqueue by workqueue and priority', [
        'name',
        'controller',
        'priority',
      ]),
      () => this.#sample(({ size }) => size, ['']),
    );
    registry.collector(
      describe(
        'unfinished_work_seconds',
        "How many seconds of work has been done that is in progress and hasn't been observed by work_duration. Large values indicate stuck threads. One can deduce the number of stuck threads by observing the rate at which this increases.",
      ),
      () => this.#sample(({ workTimes }) => workTimes.reduce((sum, time) => sum + time, 0) / 1000),
    );
    registry.collector(
      describe(
        'longest_running_processor_seconds',
        'How many seconds has the longest running processor for workqueue been running.',
      ),
      () => this.#sample(({ workTimes }) => Math.max(0, ...workTimes) / 1000),
    );
    this.observer = (name) => {
      const labels = [name, name];
      for (const counter of [adds, retries]) counter.add(labels, 0);
      for (const histogram of [waited, worked]) histogram.open(labels);
      return {
        onAdded: () => adds.add(labels),
        onDelayed: () => retries.add(labels),
        onStarted: (milliseconds) => waited.observe(labels, milliseconds / 1000),
        onDone: (milliseconds) => worked.observe(labels, milliseconds / 1000),
      };
    };
  }

  /** Shows how full the queue with a name is. */
  watch(name: string, queue: Pick<WorkQueue, 'size' | 'workTimes'>): void {
    this.#queues.set(name, queue);
  }

  *#sample(
    measure: (queue: Pick<WorkQueue, 'size' | 'workTimes'>) => number,
    moreLabels: readonly string[] = [],
  ): Generator<Sample> {
    for (const [name, queue] of this.#queues)
      yield { labels: [name, name, ...moreLabels], value: measure(queue) };
  }
}
