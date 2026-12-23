/** Metrics about the process itself, under the names that most Prometheus clients use. */
import { readdirSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { MetricInfo, MetricsRegistry } from './registry.ts';

/** Reads something below `/proc/self`, which only Linux has. */
function read<T>(from: () => T): T | undefined {
  try {
    return from();
  } catch {
    return undefined;
  }
}

/** Virtual memory in bytes. */
function virtualMemory(): number | undefined {
  const status = read(() => readFileSync('/proc/self/status', 'utf8'));
  const kibibytes = /^VmSize:\s+(\d+) kB$/m.exec(status ?? '')?.[1];
  return kibibytes === undefined ? undefined : Number(kibibytes) * 1024;
}

function maxOpenFiles(): number | undefined {
  const limits = read(() => readFileSync('/proc/self/limits', 'utf8'));
  const limit = /^Max open files\s+(\d+)/m.exec(limits ?? '')?.[1];
  return limit === undefined ? undefined : Number(limit);
}

/** Adds the metrics of this process. They are measured when somebody asks for them. */
export function processMetrics(registry: MetricsRegistry): void {
  const add = (
    name: string,
    help: string,
    measure: () => number | undefined,
    type: 'counter' | 'gauge' = 'gauge',
  ): void => {
    const info: MetricInfo = { name, help, labels: [] };
    const collect = () => {
      const value = measure();
      return value === undefined ? [] : [{ labels: [], value }];
    };
    registry.collector(info, collect, type);
  };
  const cpuSeconds = (): number => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1e6;
  };
  add('process_cpu_seconds_total', 'Total user and system CPU time spent in seconds.', cpuSeconds, 'counter');
  const startedAt = performance.timeOrigin / 1000;
  add(
    'process_start_time_seconds',
    'Start time of the process since unix epoch in seconds.',
    () => startedAt,
  );
  add('process_resident_memory_bytes', 'Resident memory size in bytes.', () => process.memoryUsage.rss());
  add('process_virtual_memory_bytes', 'Virtual memory size in bytes.', virtualMemory);
  add(
    'process_open_fds',
    'Number of open file descriptors.',
    () => read(() => readdirSync('/proc/self/fd'))?.length,
  );
  add('process_max_fds', 'Maximum number of open file descriptors.', maxOpenFiles);
  add('nodejs_heap_size_used_bytes', 'Used heap in bytes.', () => process.memoryUsage().heapUsed);
  add('nodejs_heap_size_total_bytes', 'Size of the heap in bytes.', () => process.memoryUsage().heapTotal);
  let last = performance.eventLoopUtilization();
  add(
    'nodejs_eventloop_utilization',
    'Share of the time since the last scrape in which the event loop was busy.',
    () => {
      const current = performance.eventLoopUtilization();
      const { utilization } = performance.eventLoopUtilization(current, last);
      last = current;
      return utilization;
    },
  );
}
