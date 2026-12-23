/** Finds the method for a call, runs the interceptors and the service, and turns errors into a status. */
import { ArgoError, errorMessage } from '../errors.ts';
import type { JsonObject } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type CallMethod, orAborted, type ServerCall, untilAborted } from './call.ts';
import { decode, encode } from './codec.ts';
import { decodeMessage, encodeMessage } from './frames.ts';
import { type MethodType, type ServiceName, serviceTypes } from './schema.ts';
import type { ServerExtra, Services } from './services.ts';
import { type CallStatus, RpcError, Status, statusOf } from './status.ts';

/** Implementations of services by their full gRPC names. */
export type ServiceImplementations = Partial<Services<ServerExtra>>;

/**
 * Runs around every call. It calls `next` to go on, or throws to refuse the call; what it throws after `next` replaces
 * the error of the service. `next` returns the response, or `undefined` when the server streams.
 */
export type Interceptor = (
  call: ServerCall,
  next: () => Promise<object | undefined>,
) => Promise<object | undefined>;

/** A method that can be called. */
export interface Method extends CallMethod {
  /** Reads a request. */
  decode(bytes: Uint8Array): JsonObject;
  /** Writes a response. */
  encode(message: object): Uint8Array;
  /** Calls the service with one request or a stream of them. Returns a promise or a stream. */
  handle(request: JsonObject | AsyncIterable<JsonObject>, call: ServerCall): unknown;
}

/** The two directions of a call. */
export interface Exchange {
  readonly requests: AsyncIterable<JsonObject>;
  /** Sends a response and resolves when there is room for the next one. */
  send(response: object): Promise<void>;
}

/** Options of {@link Dispatcher}. */
export interface DispatcherOptions {
  services: ServiceImplementations;
  /** Methods that are not in the schema, such as those of the health service. */
  methods?: readonly Method[];
  /** The first one is the outermost. */
  interceptors?: readonly Interceptor[];
  /** Gets errors that are bugs; the client sees only their message. */
  logger?: Logger;
}

const OK: CallStatus = { code: Status.OK, message: '', details: [] };

/** All methods of a server. */
export class Dispatcher {
  readonly #methods = new Map<string, Method>();
  /** Names of the services that have at least one method. */
  readonly serviceNames: ReadonlySet<string>;
  readonly #interceptors: readonly Interceptor[];
  readonly #logger: Logger;

  constructor({ services, methods = [], interceptors = [], logger = silentLogger }: DispatcherOptions) {
    this.#interceptors = interceptors;
    this.#logger = logger;
    for (const { name, methods: types } of serviceTypes()) {
      const service = services[name];
      if (service === undefined) continue;
      for (const type of types) this.#methods.set(type.path, serviceMethod(service, type));
    }
    for (const method of methods) this.#methods.set(method.path, method);
    this.serviceNames = new Set([...this.#methods.keys()].map((path) => splitPath(path)?.service ?? ''));
  }

  /** The method for a gRPC path. Throws an {@link RpcError} when there is none. */
  method(path: string): Method {
    const method = this.#methods.get(path);
    if (method !== undefined) return method;
    const names = splitPath(path);
    if (names === undefined)
      throw new RpcError(Status.Unimplemented, `malformed method name: ${JSON.stringify(path)}`);
    const { service, name } = names;
    throw new RpcError(
      Status.Unimplemented,
      this.serviceNames.has(service)
        ? `unknown method ${name} for service ${service}`
        : `unknown service ${service}`,
    );
  }

  /** Answers a call. Never throws: an error becomes the status. */
  async answer(method: Method, call: ServerCall, exchange: Exchange): Promise<CallStatus> {
    try {
      await orAborted(call.signal, this.#run(method, call, exchange));
      return OK;
    } catch (error) {
      if (!(error instanceof ArgoError))
        this.#logger.error(`Recovered from panic: ${errorMessage(error)}`, {
          'grpc.method': method.path,
          stack: error instanceof Error ? error.stack : undefined,
        });
      return statusOf(error);
    }
  }

  async #run(method: Method, call: ServerCall, { requests, send }: Exchange): Promise<void> {
    const { signal } = call;
    if (!method.isClientStream) call.request = await onlyRequest(requests);
    const handle = async (): Promise<object | undefined> => {
      const reply = method.handle(call.request ?? requests, call);
      if (!method.isServerStream) return messageOf(await reply);
      if (!isStream(reply)) throw new ArgoError('INTERNAL', `${method.path} did not return a stream`);
      for await (const response of untilAborted(signal, reply)) await send(messageOf(response));
      return undefined;
    };
    const chain = this.#interceptors.reduceRight<() => Promise<object | undefined>>(
      (next, interceptor) => () => interceptor(call, next),
      handle,
    );
    const response = await chain();
    if (!method.isServerStream) await send(messageOf(response));
  }
}

/** Splits `/service/method`. */
function splitPath(path: string): { service: string; name: string } | undefined {
  const at = path.lastIndexOf('/');
  return path.startsWith('/') && at > 0
    ? { service: path.slice(1, at), name: path.slice(at + 1) }
    : undefined;
}

function serviceMethod(service: Services<ServerExtra>[ServiceName], type: MethodType): Method {
  const { path, isClientStream, isServerStream, hasRequest, name, tsName, request, response } = type;
  return {
    path,
    isClientStream,
    isServerStream,
    decode: (bytes) => decodeMessage(() => decode(request, bytes)),
    encode: (message) => encodeMessage(() => encode(response, message)),
    handle(message, call) {
      const method: unknown = Reflect.get(service, tsName);
      if (typeof method !== 'function')
        throw new RpcError(Status.Unimplemented, `method ${name} not implemented`);
      return Reflect.apply(method, service, hasRequest ? [message, call] : [call]);
    },
  };
}

async function onlyRequest(requests: AsyncIterable<JsonObject>): Promise<JsonObject> {
  let only: JsonObject | undefined;
  for await (const request of requests) {
    if (only !== undefined)
      throw cardinality('received multiple request messages for non-client-streaming RPC');
    only = request;
  }
  if (only === undefined) throw cardinality('received no request message from non-client-streaming RPC');
  return only;
}

const cardinality = (problem: string): RpcError =>
  new RpcError(Status.Internal, `cardinality violation: ${problem}`);

const isStream = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value;

function messageOf(value: unknown): object {
  if (typeof value === 'object' && value !== null) return value;
  throw new ArgoError('INTERNAL', 'the service did not return a message');
}
