/** Metrics of the requests to Kubernetes API servers. */
import type { ClientMetrics, SentRequest } from '../cluster/client.ts';
import { getString } from '../json/index.ts';
import type { MetricsRegistry } from './registry.ts';

const SECONDS: readonly number[] = [0.005, 0.1, 0.5, 2, 8, 30];
/** From 64 bytes to 16 MB. */
const BYTES: readonly number[] = [64, 512, 4096, 65_536, 1_048_576, 16_777_216];

/** Counts and measures the requests of all clients that it is given to. */
export class KubeClientMetrics implements ClientMetrics {
  readonly #requests;
  readonly #retries;
  readonly #duration;
  readonly #waited;
  readonly #sentBytes;
  readonly #receivedBytes;

  constructor(registry: MetricsRegistry) {
    const describe = (name: string, help: string, labels: readonly string[]) => ({
      name: `argocd_kubectl_${name}`,
      help,
      labels: ['host', ...labels],
    });
    this.#requests = registry.counter(
      describe('requests_total', 'Number of kubectl request results', ['method', 'code']),
    );
    this.#retries = registry.counter(
      describe('request_retries_total', 'Number of kubectl request retries', ['method', 'code']),
    );
    this.#duration = registry.histogram(
      describe('request_duration_seconds', 'Request latency in seconds', ['verb']),
      SECONDS,
    );
    this.#waited = registry.histogram(
      describe('rate_limiter_duration_seconds', 'Kubectl rate limiter latency', ['verb']),
      SECONDS,
    );
    this.#sentBytes = registry.histogram(
      describe('request_size_bytes', 'Size of kubectl requests', ['method']),
      BYTES,
    );
    this.#receivedBytes = registry.histogram(
      describe('response_size_bytes', 'Size of kubectl responses', ['method']),
      BYTES,
    );
  }

  /** Forgets all values. */
  reset(): void {
    for (const metric of [
      this.#requests,
      this.#retries,
      this.#duration,
      this.#waited,
      this.#sentBytes,
      this.#receivedBytes,
    ])
      metric.reset();
  }

  waited(host: string, request: SentRequest, milliseconds: number): void {
    this.#waited.observe([host, describeRequest(request).verb], milliseconds / 1000);
  }

  sent(host: string, request: SentRequest, milliseconds: number, bytes: number): void {
    const { method, statusCode } = request;
    this.#requests.add([host, method, String(statusCode || '<error>')]);
    this.#duration.observe([host, describeRequest(request).verb], milliseconds / 1000);
    this.#sentBytes.observe([host, method], bytes);
  }

  retried(host: string, { method, statusCode }: SentRequest): void {
    this.#retries.add([host, method, String(statusCode || '<error>')]);
  }

  received(host: string, { method }: SentRequest, bytes: number): void {
    this.#receivedBytes.observe([host, method], bytes);
  }
}

const VERBS: Readonly<Record<string, string>> = {
  POST: 'Create',
  DELETE: 'Delete',
  PATCH: 'Patch',
  PUT: 'Update',
};

/** Names of a path such as `/apis/apps/v1/namespaces/web/deployments/server/scale`. */
const RESOURCE_PATH =
  /^\/(?:api\/[^/]+|apis\/[^/]+\/[^/]+)(?:\/namespaces\/(?<namespace>[^/]+)(?=\/))?\/(?<kind>[^/]+)(?:\/(?<name>[^/]+))?/;

/** What a request is about, in the words of the original. */
export function describeRequest({ method, path, query, body }: SentRequest): {
  verb: string;
  kind: string;
  namespace: string;
} {
  const { namespace = '', kind = '', name } = RESOURCE_PATH.exec(path)?.groups ?? {};
  const isWatch = query?.watch === true || query?.watch === 'true';
  const verb = VERBS[method] ?? (name !== undefined ? 'Get' : isWatch ? 'Watch' : 'List');
  // An object can be created with a request that leaves the namespace to the object itself.
  return { verb, kind, namespace: namespace || getString(body, 'metadata', 'namespace') };
}
