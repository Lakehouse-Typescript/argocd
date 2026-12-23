/** What the controller measures. */
import type { ApplicationSet } from '../../api/types.ts';
import { labelOf } from '../../kube/types.ts';
import {
  type Counter,
  DEFAULT_BUCKETS,
  type Gauge,
  type Histogram,
  type MetricsRegistry,
  metricLabels,
} from '../../metrics/registry.ts';

const NAME_LABELS = ['namespace', 'name'];

const namesOf = ({ metadata }: ApplicationSet): string[] => [metadata.namespace ?? '', metadata.name ?? ''];

/** The metrics of the controller, with the names of the original. */
export class ControllerMetrics {
  readonly #reconcile: Histogram;
  readonly #syncs: Counter;
  readonly #refreshes: Counter;
  readonly #statuses: Gauge;
  readonly #syncDelay: Histogram;

  /**
   * @param listAppSets All ApplicationSets that the controller looks after.
   * @param labels Labels of ApplicationSets that `argocd_appset_labels` shows.
   */
  constructor(
    registry: MetricsRegistry,
    listAppSets: () => Iterable<ApplicationSet>,
    labels: readonly string[],
  ) {
    this.#reconcile = registry.histogram(
      {
        name: 'argocd_appset_reconcile',
        help: 'Application reconciliation performance in seconds.',
        labels: NAME_LABELS,
      },
      DEFAULT_BUCKETS,
    );
    this.#syncs = registry.counter({
      name: 'argocd_appset_progressive_sync_syncs_triggered_total',
      help: 'Counts sync operations triggered by progressive sync',
      labels: [...NAME_LABELS, 'step'],
    });
    this.#refreshes = registry.counter({
      name: 'argocd_appset_app_refresh_total',
      help: 'Counts application refresh triggered by AppSet for progressive sync',
      labels: NAME_LABELS,
    });
    this.#statuses = registry.gauge({
      name: 'argocd_appset_progressive_sync_app_status',
      help: 'Count of apps per status (Waiting/Pending/Progressing/Healthy) per step',
      labels: [...NAME_LABELS, 'step', 'progressiveStatus'],
    });
    this.#syncDelay = registry.histogram(
      {
        name: 'argocd_appset_progressive_sync_detection_to_trigger_seconds',
        help: 'Time between detecting applications to sync and triggering their sync during a progressive sync wave',
        labels: NAME_LABELS,
      },
      [0.05, 0.1, 0.15, 0.5, 1, 5],
    );
    describeAppSets(registry, listAppSets, labels);
  }

  /** One look at an ApplicationSet has ended. */
  observeReconcile(appSet: ApplicationSet, milliseconds: number): void {
    this.#reconcile.observe(namesOf(appSet), milliseconds / 1000);
  }

  /** An Application of a step starts to sync. */
  countSync(appSet: ApplicationSet, step: string): void {
    this.#syncs.add([...namesOf(appSet), step]);
  }

  /** The controller has asked for the refresh of an Application. */
  countRefresh(appSet: ApplicationSet): void {
    this.#refreshes.add(namesOf(appSet));
  }

  /** Time from the start of the look at a rollout until its Applications can sync. */
  observeSyncDelay(appSet: ApplicationSet, milliseconds: number): void {
    this.#syncDelay.observe(namesOf(appSet), milliseconds / 1000);
  }

  /** Shows how far a rollout has come. */
  setRolloutStatus(appSet: ApplicationSet): void {
    const [namespace = '', name = ''] = namesOf(appSet);
    this.#statuses.delete((labels) => labels[0] === namespace && labels[1] === name);
    const counts = new Map<string, { labels: string[]; count: number }>();
    for (const { step = '', status } of appSet.status?.applicationStatus ?? []) {
      const key = `${step} ${status}`;
      const entry = counts.get(key) ?? { labels: [namespace, name, step, status], count: 0 };
      entry.count++;
      counts.set(key, entry);
    }
    for (const { labels, count } of counts.values()) this.#statuses.set(labels, count);
  }
}

function describeAppSets(
  registry: MetricsRegistry,
  listAppSets: () => Iterable<ApplicationSet>,
  labels: readonly string[],
): void {
  const info = {
    name: 'argocd_appset_info',
    help: 'Information about applicationset',
    labels: [...NAME_LABELS, 'resource_update_status'],
  };
  registry.collector(info, () =>
    Array.from(listAppSets(), (appSet) => {
      const isUpdated = appSet.status?.conditions?.findLast(({ type }) => type === 'ResourcesUpToDate');
      return { labels: [...namesOf(appSet), isUpdated?.reason ?? 'Unknown'], value: 1 };
    }),
  );
  const owned = {
    name: 'argocd_appset_owned_applications',
    help: 'Number of applications owned by the applicationset',
    labels: NAME_LABELS,
  };
  registry.collector(owned, () =>
    Array.from(listAppSets(), (appSet) => ({
      labels: namesOf(appSet),
      value: appSet.status?.resources?.length ?? 0,
    })),
  );
  if (labels.length === 0) return;
  const shown = {
    name: 'argocd_appset_labels',
    help: 'Applicationset labels translated to Prometheus labels',
    labels: [...NAME_LABELS, ...metricLabels('label', labels)],
  };
  registry.collector(shown, () =>
    Array.from(listAppSets(), (appSet) => ({
      labels: [...namesOf(appSet), ...labels.map((label) => labelOf(appSet, label) ?? '')],
      value: 1,
    })),
  );
}
