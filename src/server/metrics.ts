/** What the API server counts and measures, under the names of the original. */
import type { RedisMetrics } from '../cache/index.ts';
import { GrpcServerMetrics } from '../metrics/grpc.ts';
import { KubeClientMetrics } from '../metrics/kube-client.ts';
import { redisMetrics } from '../metrics/redis.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { SERVER_VERSION } from '../version.ts';

/** The metrics of one API server. The cache and the clients for Kubernetes, which exist before it, get their parts. */
export class ServerMetrics {
  readonly registry = new MetricsRegistry();
  /** For the clients of all clusters. */
  readonly clients = new KubeClientMetrics(this.registry);
  /** For the cache. */
  readonly redis: RedisMetrics = redisMetrics(this.registry, {
    initiator: 'argocd-server',
    help: 'Number of kubernetes requests executed during application reconciliation.',
    duration: 'argocd_redis_request_duration',
  });
  /** The calls of all services. */
  readonly calls: GrpcServerMetrics;

  readonly #extensionRequests = this.registry.counter({
    name: 'argocd_proxy_extension_request_total',
    help: 'Number of requests sent to configured proxy extensions.',
    labels: ['extension', 'status'],
  });
  readonly #extensionDuration = this.registry.histogram(
    {
      name: 'argocd_proxy_extension_request_duration_seconds',
      help: 'Request duration in seconds between the Argo CD API server and the extension backend.',
      labels: ['extension'],
    },
    [0.1, 0.25, 0.5, 1, 2, 5, 10],
  );
  readonly #logins = this.registry.counter({
    name: 'argocd_login_request_total',
    help: 'Number of login requests to the Argo CD API server.',
    labels: ['status'],
  });

  constructor({ grpcTimeHistogram = false }: { grpcTimeHistogram?: boolean } = {}) {
    this.registry
      .gauge({ name: 'argocd_info', help: 'ArgoCD version information', labels: ['version'] })
      .set([SERVER_VERSION], 1);
    this.calls = new GrpcServerMetrics(this.registry, { hasTimeHistogram: grpcTimeHistogram });
  }

  /** Counts an answer of the backend of an extension. */
  extensionRequest(extension: string, status: number, milliseconds: number): void {
    this.#extensionRequests.add([extension, String(status)]);
    this.#extensionDuration.observe([extension], milliseconds / 1000);
  }

  /** Counts a login of a local user. */
  login(status: 'success' | 'failure'): void {
    this.#logins.add([status]);
  }
}
