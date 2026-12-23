/** Metrics of a gRPC server, under the names of `go-grpc-prometheus`. */
import {
  type Interceptor,
  type ServerCall,
  type ServiceImplementations,
  Status,
  statusName,
  statusOf,
} from '../rpc/index.ts';
import { serviceTypes } from '../rpc/schema.ts';
import { DEFAULT_BUCKETS, type Histogram, type MetricsRegistry } from './registry.ts';

const METHOD_LABELS = ['grpc_type', 'grpc_service', 'grpc_method'];

/** Labels of a method. */
function labelsOf({ path, isClientStream, isServerStream }: ServerCall['method']): string[] {
  const at = path.lastIndexOf('/');
  const client = isClientStream ? 'client' : 'server';
  const kind = isClientStream && isServerStream ? 'bidi_stream' : `${client}_stream`;
  return [isClientStream || isServerStream ? kind : 'unary', path.slice(1, at), path.slice(at + 1)];
}

/** Counts the calls and the messages of a server. */
export class GrpcServerMetrics {
  readonly #started;
  readonly #handled;
  readonly #received;
  readonly #sent;
  readonly #handling: Histogram | undefined;

  constructor(registry: MetricsRegistry, { hasTimeHistogram = false }: { hasTimeHistogram?: boolean } = {}) {
    const counter = (name: string, help: string, labels = METHOD_LABELS) =>
      registry.counter({ name: `grpc_server_${name}_total`, help, labels });
    this.#started = counter('started', 'Total number of RPCs started on the server.');
    this.#handled = counter(
      'handled',
      'Total number of RPCs completed on the server, regardless of success or failure.',
      [...METHOD_LABELS, 'grpc_code'],
    );
    this.#received = counter('msg_received', 'Total number of RPC stream messages received on the server.');
    this.#sent = counter('msg_sent', 'Total number of gRPC stream messages sent by the server.');
    if (hasTimeHistogram)
      this.#handling = registry.histogram(
        {
          name: 'grpc_server_handling_seconds',
          help: 'Histogram of response latency (seconds) of gRPC that had been application-level handled by the server.',
          labels: METHOD_LABELS,
        },
        DEFAULT_BUCKETS,
      );
  }

  /** Counts the calls. */
  readonly countCalls: Interceptor = async (call, next) => {
    const labels = labelsOf(call.method);
    const start = performance.now();
    this.#started.add(labels);
    if (call.request !== undefined) this.#received.add(labels);
    let code: number = Status.OK;
    try {
      const response = await next();
      if (response !== undefined) this.#sent.add(labels);
      return response;
    } catch (error) {
      code = statusOf(error).code;
      throw error;
    } finally {
      this.#handled.add([...labels, statusName(code)]);
      this.#handling?.observe(labels, (performance.now() - start) / 1000);
    }
  };

  /**
   * The services with a count of the messages in their streams, which interceptors do not see. With `startsAtZero`, all
   * methods are there before the first call, so that monitoring sees that call as a change.
   */
  observe(services: ServiceImplementations, startsAtZero = true): ServiceImplementations {
    if (startsAtZero)
      for (const { name, methods } of serviceTypes()) {
        if (services[name] === undefined) continue;
        for (const method of methods) {
          const labels = labelsOf(method);
          for (const counter of [this.#started, this.#received, this.#sent]) counter.add(labels, 0);
          for (const code of Object.values(Status))
            if (typeof code === 'number') this.#handled.add([...labels, statusName(code)], 0);
        }
      }
    return Object.fromEntries(
      Object.entries(services).map(([name, service]) => [name, this.#countingStreams(service)]),
    );
  }

  #countingStreams<S extends object>(service: S): S {
    const sent = this.#sent;
    return new Proxy(service, {
      get(target, name) {
        const method: unknown = Reflect.get(target, name);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]): unknown => {
          const reply: unknown = Reflect.apply(method, target, args);
          const call = args.at(-1) as ServerCall;
          return call.method.isServerStream
            ? counted(reply as AsyncIterable<object>, () => sent.add(labelsOf(call.method)))
            : reply;
        };
      },
    });
  }
}

async function* counted<T>(items: AsyncIterable<T>, count: () => void): AsyncGenerator<T> {
  for await (const item of items) {
    count();
    yield item;
  }
}
