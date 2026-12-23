/** The standard service `grpc.health.v1.Health`, with which probes and load balancers check a server. */
import { getString } from '../json/index.ts';
import type { ServerCall } from './call.ts';
import type { Method } from './dispatch.ts';
import { RpcError, Status } from './status.ts';
import { DELIMITED, readFields, VARINT, WireWriter } from './wire.ts';

/** Statuses by their numbers in the protocol. */
const STATUSES = ['UNKNOWN', 'SERVING', 'NOT_SERVING', 'SERVICE_UNKNOWN'] as const;

/** How a server, or a service of it, is. */
export type HealthStatus = (typeof STATUSES)[number];

const SERVICE = '/grpc.health.v1.Health';

/** Path of the method that checks a service. */
export const HEALTH_CHECK = `${SERVICE}/Check`;

/** Keeps the status of a server and tells it to clients. Pass {@link methods} to the dispatcher. */
export class HealthService {
  /** By service name; the empty name stands for the whole server. */
  readonly #statuses = new Map<string, HealthStatus>([['', 'SERVING']]);
  readonly #watchers = new Set<() => void>();

  /** Sets the status of a service, or of the whole server when the name is empty. */
  set(service: string, status: HealthStatus): void {
    this.#statuses.set(service, status);
    for (const notify of this.#watchers) notify();
  }

  /** The methods for clients. */
  get methods(): Method[] {
    return [
      {
        path: HEALTH_CHECK,
        isClientStream: false,
        isServerStream: false,
        decode: readService,
        encode: writeHealth,
        handle: (_request, call) => {
          const status = this.#statuses.get(serviceOf(call));
          if (status === undefined) throw new RpcError(Status.NotFound, 'unknown service');
          return { status };
        },
      },
      {
        path: `${SERVICE}/List`,
        isClientStream: false,
        isServerStream: false,
        decode: () => ({}),
        encode: writeStatuses,
        handle: () => this.#statuses,
      },
      {
        path: `${SERVICE}/Watch`,
        isClientStream: false,
        isServerStream: true,
        decode: readService,
        encode: writeHealth,
        handle: (_request, call) => this.#watch(serviceOf(call), call.signal),
      },
    ];
  }

  async *#watch(service: string, signal: AbortSignal): AsyncGenerator<{ status: HealthStatus }> {
    let last: HealthStatus | undefined;
    while (!signal.aborted) {
      const status = this.#statuses.get(service) ?? 'SERVICE_UNKNOWN';
      if (status !== last) yield { status };
      last = status;
      if (status === (this.#statuses.get(service) ?? 'SERVICE_UNKNOWN')) await this.#change(signal);
    }
  }

  /** Resolves when a status was set or the signal is aborted. */
  #change(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        this.#watchers.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      this.#watchers.add(done);
      signal.addEventListener('abort', done);
      if (signal.aborted) done();
    });
  }
}

const serviceOf = ({ request }: ServerCall): string => getString(request ?? {}, 'service');

/** Reads a request with the name of a service. */
function readService(bytes: Uint8Array): { service: string } {
  let service = '';
  readFields(bytes, 'HealthCheckRequest', (number, reader) => {
    const isName = number === 1 && reader.wireType === DELIMITED;
    if (isName) service = reader.text();
    return isName;
  });
  return { service };
}

/** Writes a request for the status of a service. */
export function writeHealthRequest(service: string): Uint8Array {
  const writer = new WireWriter(64);
  if (service !== '') writer.textField(1, service);
  return writer.finish();
}

/** Reads the answer to a health check. */
export function readHealth(bytes: Uint8Array): HealthStatus {
  let status = 0;
  readFields(bytes, 'HealthCheckResponse', (number, reader) => {
    const isStatus = number === 1 && reader.wireType === VARINT;
    if (isStatus) status = reader.int32();
    return isStatus;
  });
  return STATUSES[status] ?? 'UNKNOWN';
}

function writeHealth(message: object): Uint8Array {
  const names: readonly unknown[] = STATUSES;
  const status = 'status' in message ? names.indexOf(message.status) : 0;
  const writer = new WireWriter(16);
  if (status > 0) {
    writer.unsigned(status);
    writer.tag(1, VARINT);
  }
  return writer.finish();
}

/** Writes a map from service names to health responses. */
function writeStatuses(statuses: object): Uint8Array {
  const writer = new WireWriter(256);
  if (!(statuses instanceof Map)) return writer.finish();
  for (const [service, status] of statuses)
    writer.messageField(1, () => {
      writer.bytes(writeHealth({ status }));
      writer.tag(2, DELIMITED);
      writer.textField(1, String(service));
    });
  return writer.finish();
}
