/** Metrics in the text format of Prometheus. */
import { compareStrings } from '../json/index.ts';

/** Buckets that the Prometheus client of Go uses by default, in seconds. */
export const DEFAULT_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** One value of a metric. */
export interface Sample {
  /** Values for the labels of the metric, in the same order. */
  readonly labels: readonly string[];
  readonly value: number;
}

/** Describes a metric. */
export interface MetricInfo {
  readonly name: string;
  readonly help: string;
  readonly labels: readonly string[];
}

/** A metric that can write itself down. */
interface Metric {
  readonly name: string;
  render(): string[];
}

/** All metrics of a process, or of a part of it. */
export class MetricsRegistry {
  readonly #metrics = new Map<string, Metric>();

  /** Adds a metric that only grows. */
  counter(info: MetricInfo): Counter {
    return this.#add(new Counter(info));
  }

  /** Adds a metric that can take any value. */
  gauge(info: MetricInfo): Gauge {
    return this.#add(new Gauge(info));
  }

  /** Adds a metric that counts values by their size. */
  histogram(info: MetricInfo, buckets: readonly number[]): Histogram {
    return this.#add(new Histogram(info, buckets));
  }

  /** Adds a metric whose values are looked up when the metrics are read. */
  collector(info: MetricInfo, collect: () => Iterable<Sample>, type: 'counter' | 'gauge' = 'gauge'): void {
    this.#add({ name: info.name, render: () => renderSamples(info, type, collect()) });
  }

  /** The metrics as text, sorted by name. Metrics without a value are left out. */
  render(): string {
    const metrics = [...this.#metrics.values()].sort((a, b) => compareStrings(a.name, b.name));
    return metrics.flatMap((metric) => metric.render()).join('');
  }

  #add<T extends Metric>(metric: T): T {
    this.#metrics.set(metric.name, metric);
    return metric;
  }
}

/** Values by labels. */
class Values {
  readonly #values = new Map<string, Sample>();

  get(labels: readonly string[]): number {
    return this.#values.get(JSON.stringify(labels))?.value ?? 0;
  }

  set(labels: readonly string[], value: number): void {
    this.#values.set(JSON.stringify(labels), { labels: [...labels], value });
  }

  delete(matches: (labels: readonly string[]) => boolean): void {
    for (const [key, { labels }] of this.#values) if (matches(labels)) this.#values.delete(key);
  }

  clear(): void {
    this.#values.clear();
  }

  [Symbol.iterator](): Iterator<Sample> {
    return this.#values.values();
  }
}

/** A metric that only grows. */
export class Counter implements Metric {
  readonly #info: MetricInfo;
  readonly #values = new Values();

  constructor(info: MetricInfo) {
    this.#info = info;
  }

  get name(): string {
    return this.#info.name;
  }

  /** Adds to the value for these labels. */
  add(labels: readonly string[], amount = 1): void {
    this.#values.set(labels, this.#values.get(labels) + amount);
  }

  render(): string[] {
    return renderSamples(this.#info, 'counter', this.#values);
  }

  /** Forgets all values. */
  reset(): void {
    this.#values.clear();
  }
}

/** A metric that can take any value. */
export class Gauge implements Metric {
  readonly #info: MetricInfo;
  readonly #values = new Values();

  constructor(info: MetricInfo) {
    this.#info = info;
  }

  get name(): string {
    return this.#info.name;
  }

  /** Sets the value for these labels. */
  set(labels: readonly string[], value: number): void {
    this.#values.set(labels, value);
  }

  /** Adds to the value for these labels; the amount may be negative. */
  add(labels: readonly string[], amount: number): void {
    this.#values.set(labels, this.#values.get(labels) + amount);
  }

  /** Removes the values for which `matches` is true. */
  delete(matches: (labels: readonly string[]) => boolean): void {
    this.#values.delete(matches);
  }

  render(): string[] {
    return renderSamples(this.#info, 'gauge', this.#values);
  }

  /** Forgets all values. */
  reset(): void {
    this.#values.clear();
  }
}

/** The values of a histogram for the same labels. */
interface Series {
  readonly labels: readonly string[];
  readonly counts: number[];
  sum: number;
  count: number;
}

/** A metric that counts values by their size. */
export class Histogram implements Metric {
  readonly #info: MetricInfo;
  readonly #buckets: readonly number[];
  readonly #series = new Map<string, Series>();

  constructor(info: MetricInfo, buckets: readonly number[]) {
    this.#info = info;
    this.#buckets = buckets;
    // Without labels there is only one series, which is there from the start.
    if (info.labels.length === 0) this.#seriesOf([]);
  }

  get name(): string {
    return this.#info.name;
  }

  /** Shows the series for these labels, even while it has no values. */
  open(labels: readonly string[]): void {
    this.#seriesOf(labels);
  }

  /** Counts a value. */
  observe(labels: readonly string[], value: number): void {
    const series = this.#seriesOf(labels);
    for (const [index, limit] of this.#buckets.entries())
      if (value <= limit) series.counts[index] = (series.counts[index] ?? 0) + 1;
    series.sum += value;
    series.count += 1;
  }

  #seriesOf(labels: readonly string[]): Series {
    const key = JSON.stringify(labels);
    let series = this.#series.get(key);
    if (!series) {
      series = { labels: [...labels], counts: this.#buckets.map(() => 0), sum: 0, count: 0 };
      this.#series.set(key, series);
    }
    return series;
  }

  /** Forgets all values. */
  reset(): void {
    this.#series.clear();
  }

  render(): string[] {
    if (this.#series.size === 0) return [];
    const { name, labels: names } = this.#info;
    const lines = header(this.#info, 'histogram');
    const sorted = [...this.#series.values()].sort((a, b) => compareLabels(a.labels, b.labels));
    for (const { labels, counts, sum, count } of sorted) {
      const line = (suffix: string, value: number, le?: string): string =>
        `${name}${suffix}${formatLabels(names, labels, le === undefined ? [] : [['le', le]])} ${formatValue(value)}\n`;
      for (const [index, limit] of this.#buckets.entries())
        lines.push(line('_bucket', counts[index] ?? 0, formatValue(limit)));
      lines.push(line('_bucket', count, '+Inf'), line('_sum', sum), line('_count', count));
    }
    return lines;
  }
}

/** Names of metric labels for labels of Kubernetes objects, such as `label_team_name` for `team-name`. */
export const metricLabels = (prefix: string, labels: readonly string[]): string[] =>
  labels.map((label) => `${prefix}_${label.replace(/[^a-zA-Z0-9_]/g, '_')}`);

const header = ({ name, help }: MetricInfo, type: string): string[] => [
  `# HELP ${name} ${help.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')}\n`,
  `# TYPE ${name} ${type}\n`,
];

function renderSamples(info: MetricInfo, type: string, samples: Iterable<Sample>): string[] {
  const sorted = [...samples].sort((a, b) => compareLabels(a.labels, b.labels));
  if (sorted.length === 0) return [];
  const lines = sorted.map(
    ({ labels, value }) => `${info.name}${formatLabels(info.labels, labels)} ${formatValue(value)}\n`,
  );
  return [...header(info, type), ...lines];
}

function compareLabels(a: readonly string[], b: readonly string[]): number {
  for (const [index, value] of a.entries()) {
    const order = compareStrings(value, b[index] ?? '');
    if (order !== 0) return order;
  }
  return 0;
}

/** The labels sorted by name, followed by the `last` ones. */
function formatLabels(
  names: readonly string[],
  values: readonly string[],
  last: readonly [name: string, value: string][] = [],
): string {
  const pairs = names.map((name, index): [string, string] => [name, values[index] ?? '']);
  const quoted = (value: string): string =>
    value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
  pairs.sort(([a], [b]) => compareStrings(a, b));
  pairs.push(...last);
  if (pairs.length === 0) return '';
  return `{${pairs.map(([name, value]) => `${name}="${quoted(value)}"`).join(',')}}`;
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  const text = value !== 0 && Math.abs(value) < 1e-4 ? value.toExponential() : String(value);
  return text.replace(/e([+-])([0-9])$/, 'e$10$2');
}
