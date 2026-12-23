/** Metrics that controllers made with the library controller-runtime have, for dashboards that know their names. */
import type { SentRequest } from '../cluster/client.ts';
import type { WorkQueue } from '../controller/work-queue.ts';
import { KubeClientMetrics } from './kube-client.ts';
import type { Counter, Histogram, MetricsRegistry } from './registry.ts';

const SECONDS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.25, 1.5,
  1.75, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 40, 50, 60,
];

const RESULTS = ['error', 'requeue', 'requeue_after', 'success'] as const;

/** How one look at an object has ended. */
export type ReconcileResult = (typeof RESULTS)[number];

/** Describes a controller for {@link ReconcileMetrics}. */
export interface ReconcileMetricsOptions {
  /** Name of the controller. */
  readonly controller: string;
  readonly queue: Pick<WorkQueue, 'running'>;
  /** Objects that the controller works on at the same time. */
  readonly workers: number;
}

/** Counts how often a controller looks at its objects. */
export class ReconcileMetrics {
  readonly #labels: readonly string[];
  readonly #total: Counter;
  readonly #errors: Counter;
  readonly #seconds: Histogram;

  constructor(registry: MetricsRegistry, { controller, queue, workers }: ReconcileMetricsOptions) {
    const describe = (name: string, help: string, labels: readonly string[] = []) => ({
      name: `controller_runtime_${name}`,
      help,
      labels: ['controller', ...labels],
    });
    const labels = [controller];
    this.#labels = labels;
    this.#total = registry.counter(
      describe('reconcile_total', 'Total number of reconciliations per controller', ['result']),
    );
    for (const result of RESULTS) this.#total.add([controller, result], 0);
    this.#errors = registry.counter(
      describe('reconcile_errors_total', 'Total number of reconciliation errors per controller'),
    );
    this.#errors.add(labels, 0);
    this.#seconds = registry.histogram(
      describe('reconcile_time_seconds', 'Length of time per reconciliation per controller'),
      SECONDS,
    );
    registry
      .gauge(describe('max_concurrent_reconciles', 'Maximum number of concurrent reconciles per controller'))
      .set(labels, workers);
    registry.collector(describe('active_workers', 'Number of currently used workers per controller'), () => [
      { labels, value: queue.running },
    ]);
  }

  count(result: ReconcileResult, milliseconds: number): void {
    this.#total.add([...this.#labels, result]);
    if (result === 'error') this.#errors.add(this.#labels);
    this.#seconds.observe(this.#labels, milliseconds / 1000);
  }
}

/** Counts requests to Kubernetes API servers under both names that the ApplicationSet controller has for them. */
export class ControllerClientMetrics extends KubeClientMetrics {
  readonly #requests: Counter;

  constructor(registry: MetricsRegistry) {
    super(registry);
    this.#requests = registry.counter({
      name: 'rest_client_requests_total',
      help: 'Number of HTTP requests, partitioned by status code, method, and host.',
      labels: ['code', 'host', 'method'],
    });
  }

  override sent(host: string, request: SentRequest, milliseconds: number, bytes: number): void {
    super.sent(host, request, milliseconds, bytes);
    this.#requests.add([String(request.statusCode || '<error>'), host, request.method]);
  }

  override reset(): void {
    super.reset();
    this.#requests.reset();
  }
}
