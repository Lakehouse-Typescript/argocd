/** Metrics about requests to the GitHub API. */

import { DEFAULT_BUCKETS, type Gauge, type MetricsRegistry } from '../../metrics/registry.ts';
import type { ScmAnswer } from '../scm/http.ts';

/** Counts requests to GitHub. */
export interface GitHubMetrics {
  /** `answer` is missing when there was none. */
  observe(
    request: { readonly method: string; readonly path: string },
    seconds: number,
    answer: Pick<ScmAnswer, 'status' | 'headers'> | undefined,
    appSet: { readonly namespace: string; readonly name: string },
  ): void;
}

/** Adds the metrics about GitHub to a registry. */
export function gitHubMetrics(registry: MetricsRegistry, now: () => number = Date.now): GitHubMetrics {
  const appSetLabels = ['appset_namespace', 'appset_name'];
  const requests = registry.counter({
    name: 'argocd_github_api_requests_total',
    help: 'Total number of GitHub API requests',
    labels: ['method', 'endpoint', 'status', ...appSetLabels],
  });
  const durations = registry.histogram(
    {
      name: 'argocd_github_api_request_duration_seconds',
      help: 'GitHub API request duration in seconds',
      labels: ['method', 'endpoint', ...appSetLabels],
    },
    DEFAULT_BUCKETS,
  );
  const gauge = (name: string, help: string): Gauge =>
    registry.gauge({
      name: `argocd_github_api_rate_limit_${name}`,
      help,
      labels: ['endpoint', ...appSetLabels, 'resource'],
    });
  const limits: readonly [header: string, gauge: Gauge, convert: (value: number) => number][] = [
    [
      'x-ratelimit-remaining',
      gauge('remaining', 'The number of requests remaining in the current rate limit window'),
      (value) => value,
    ],
    [
      'x-ratelimit-limit',
      gauge('limit', 'The maximum number of requests that you can make per hour'),
      (value) => value,
    ],
    [
      'x-ratelimit-reset',
      gauge('reset_seconds', 'The time left till the current rate limit window resets, in seconds'),
      (value) => value - Math.floor(now() / 1000),
    ],
    [
      'x-ratelimit-used',
      gauge('used', 'The number of requests used in the current rate limit window'),
      (value) => value,
    ],
  ];
  return {
    observe({ method, path }, seconds, answer, { namespace, name }) {
      durations.observe([method, path, namespace, name], seconds);
      requests.add([method, path, String(answer?.status ?? 0), namespace, name]);
      if (!answer) return;
      const resource = answer.headers['x-ratelimit-resource'] ?? '';
      for (const [header, limit, convert] of limits) {
        const text = answer.headers[header] ?? '';
        if (/^[+-]?[0-9]+$/.test(text)) limit.set([path, namespace, name, resource], convert(Number(text)));
      }
    },
  };
}
