/** Metrics of the requests to Redis. */
import type { RedisMetrics } from '../cache/index.ts';
import type { MetricsRegistry } from './registry.ts';

/** Adds the metrics to a registry. Every component of the original has its own help text for them. */
export function redisMetrics(
  registry: MetricsRegistry,
  { initiator, help, duration }: { initiator: string; help: string; duration: string },
): RedisMetrics {
  const requests = registry.counter({
    name: 'argocd_redis_request_total',
    help,
    labels: ['initiator', 'command', 'failed'],
  });
  const seconds = registry.histogram(
    { name: duration, help: 'Redis requests duration.', labels: ['initiator'] },
    [0.1, 0.25, 0.5, 1, 2],
  );
  return {
    redisRequest(command, isFailed, milliseconds) {
      requests.add([initiator, command, String(isFailed)]);
      seconds.observe([initiator], milliseconds / 1000);
    },
  };
}
