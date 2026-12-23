/** Runs a gRPC server with its metrics and health checks: what the repo server and the commit server share. */
import type { TlsOptions } from 'node:tls';
import type { Cli } from '../cli/cli.ts';
import { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { GrpcServerMetrics } from '../metrics/grpc.ts';
import { processMetrics } from '../metrics/process.ts';
import type { MetricsRegistry } from '../metrics/registry.ts';
import { MetricsServer } from '../metrics/server.ts';
import {
  Dispatcher,
  HealthService,
  logCalls,
  type Method,
  RpcClient,
  RpcServer,
  reflectionMethods,
  type ServiceImplementations,
} from '../rpc/index.ts';
import { VersionServer } from '../server/version.ts';
import type { KeyPair } from '../settings/key-pair.ts';

/** Options of {@link serveGrpc}. */
export interface GrpcServiceOptions {
  readonly name: string;
  readonly services: ServiceImplementations;
  readonly registry: MetricsRegistry;
  readonly address: string;
  readonly port: number;
  readonly metricsAddress: string;
  readonly metricsPort: number;
  /** Without it, connections are not encrypted. */
  readonly tls?: TlsOptions | undefined;
  /** For the server's own health check when clients need a certificate. */
  readonly clientCertificate?: KeyPair | undefined;
  /** Logs and counts the calls, and describes the services to tools such as `grpcurl`. */
  readonly isObserved?: boolean;
}

/** Longest gRPC message in bytes. */
export const maxGrpcMessageSize = (read: EnvironmentReader): number =>
  read.integer('ARGOCD_GRPC_MAX_SIZE_MB', 100) * 1024 * 1024;

/** Starts the servers, which are closed with the program. */
export async function serveGrpc(cli: Cli, options: GrpcServiceOptions): Promise<void> {
  const { name, registry, address, port, tls, isObserved = false } = options;
  const read = new EnvironmentReader(cli.env, cli.log);
  let services: ServiceImplementations = {
    'version.VersionService': new VersionServer({ disableAuth: true }),
    ...options.services,
  };
  const hasTimeHistogram = cli.env['ARGOCD_ENABLE_GRPC_TIME_HISTOGRAM'] === 'true';
  const metrics = isObserved ? new GrpcServerMetrics(registry, { hasTimeHistogram }) : undefined;
  if (metrics !== undefined) services = metrics.observe(services, false);
  const methods: Method[] = [...new HealthService().methods];
  const names = (): string[] => [
    ...Object.keys(services),
    ...new Set(methods.map(({ path }) => path.slice(1, path.lastIndexOf('/')))),
  ];
  if (isObserved) methods.push(...reflectionMethods(names));
  const maxMessageSize = maxGrpcMessageSize(read);
  processMetrics(registry);
  const server = new RpcServer({
    dispatcher: new Dispatcher({
      services,
      methods,
      interceptors: metrics === undefined ? [] : [logCalls(cli.log), metrics.countCalls],
      logger: cli.log,
    }),
    ...(tls && { tls }),
    maxMessageSize,
    minPingIntervalMs: read.duration('ARGOCD_GRPC_KEEP_ALIVE_MIN', 10_000),
    logger: cli.log,
  });
  cli.use(
    await MetricsServer.start({
      registry,
      port: options.metricsPort,
      host: options.metricsAddress,
      logger: cli.log,
      checkHealth: (isFull, signal) => (isFull ? checkSelf(options, signal) : undefined),
    }),
  );
  await server.listen({ port, host: address });
  cli.use({ [Symbol.asyncDispose]: () => server.close() });
  cli.log.info(`${name} is listening on ${address.includes(':') ? `[${address}]` : address}:${port}`);
}

/** Connects like a client, to find out whether the server still works. */
async function checkSelf(options: GrpcServiceOptions, signal: AbortSignal): Promise<void> {
  const { port, tls, clientCertificate } = options;
  const own = clientCertificate && {
    cert: clientCertificate.certificate,
    key: clientCertificate.privateKey,
  };
  const client = new RpcClient({
    address: `${selfAddress(options.address)}:${port}`,
    tls: tls !== undefined && { rejectUnauthorized: false, ...own },
  });
  try {
    const status = await client.check('', { signal });
    if (status !== 'SERVING') throw new ArgoError('UNAVAILABLE', `grpc health check status is '${status}'`);
  } finally {
    await client.close();
  }
}

/** The address at which a server that listens on all addresses can reach itself. */
function selfAddress(address: string): string {
  if (address === '' || address === '0.0.0.0') return '127.0.0.1';
  const host = address === '::' ? '::1' : address;
  return host.includes(':') ? `[${host}]` : host;
}
