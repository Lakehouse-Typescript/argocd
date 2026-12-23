/** Calls the services of a remote server. */
import type { Socket } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { retry } from '../async.ts';
import type { Endpoint } from '../cluster/proxy.ts';
import { ArgoError } from '../errors.ts';
import type { JsonObject } from '../json/index.ts';
import { type CallOptions, CallScope, orAborted } from './call.ts';
import { type Channel, timeoutHeader } from './channel.ts';
import { decode, encode } from './codec.ts';
import { decodeMessage, encodeMessage, MAX_MESSAGE_SIZE } from './frames.ts';
import { GrpcChannel } from './grpc-client.ts';
import { GrpcWebChannel } from './grpc-web-client.ts';
import { HEALTH_CHECK, type HealthStatus, readHealth, writeHealthRequest } from './health.ts';
import { isSendable, Metadata, type MetadataInit } from './metadata.ts';
import { type MethodType, type ServiceName, serviceType } from './schema.ts';
import type { ClientExtra, Services } from './services.ts';
import { RpcError, Status } from './status.ts';

/** Options of {@link RpcClient}. */
export interface ClientOptions {
  /** `host:port` or `unix:/path/to/socket`. Without a port, 443 is used. */
  address: string;
  /**
   * How to check the server and log in: `ca`, `cert`, `key`, `rejectUnauthorized`, `servername`. By default, the server
   * must have a certificate that Node trusts. `false` connects without encryption. A function is asked before every
   * connection, so that certificates can be renewed.
   */
  tls?: ConnectionOptions | (() => ConnectionOptions | Promise<ConnectionOptions>) | false;
  /** Uses gRPC-Web, for servers behind proxies that do not know HTTP/2. */
  grpcWeb?: boolean;
  /** Path below which the server is; only for gRPC-Web. */
  rootPath?: string;
  /** Sent with every call, such as `token`. A function is asked before every call. */
  metadata?: MetadataInit | (() => MetadataInit | Promise<MetadataInit>);
  /** Name and version of the program, such as `argocd-client/v3.6.7`. */
  userAgent?: string;
  /** Longest response in bytes; 200 MiB by default. */
  maxMessageSize?: number;
  /**
   * How often to try a call when the server is not available or overloaded, with a second in between; 1 by default.
   * Calls that stream requests are never repeated.
   */
  attempts?: number;
  /** Time limit for each attempt of a call without streams; none by default. */
  timeoutMs?: number;
  /** Interval of pings while there are calls; none by default. The server must allow them. */
  keepAliveMs?: number;
  /**
   * Return integers beyond 2^53 as `bigint`, which `JSON.stringify` cannot write, rather than rounded; true by default.
   */
  exactIntegers?: boolean;
  /** Return `items: []` for a list without entries, rather than `null` like the original; false by default. */
  emptyItems?: boolean;
  /** Opens the connection in another way, e.g. through a port forward. */
  connect?: (signal: AbortSignal) => Promise<Socket>;
}

const RETRY_DELAY = 1000;

/** Calls the services of one server. It connects with the first call. */
export class RpcClient implements AsyncDisposable {
  readonly #channel: Channel;
  readonly #metadata: () => Promise<MetadataInit>;
  readonly #userAgent: string;
  readonly #attempts: number;
  readonly #timeoutMs: number | undefined;
  readonly #exactIntegers: boolean;
  readonly #emptyItems: boolean;

  constructor(options: ClientOptions) {
    const { address, tls = {}, rootPath = '', maxMessageSize = MAX_MESSAGE_SIZE } = options;
    const target = parseAddress(address);
    const common = {
      target,
      tls: tls === false ? undefined : async () => (typeof tls === 'function' ? tls() : tls),
      connect: options.connect,
      authority: 'path' in target ? 'localhost' : address,
      maxMessageSize,
    };
    const isWeb = options.grpcWeb === true || rootPath !== '';
    this.#channel = isWeb
      ? new GrpcWebChannel({ ...common, rootPath: rootPath.replace(/^\/+|\/+$/g, '') })
      : new GrpcChannel({ ...common, keepAliveMs: options.keepAliveMs ?? 0 });
    const { metadata = {} } = options;
    this.#metadata = async () => (typeof metadata === 'function' ? metadata() : metadata);
    this.#userAgent = [options.userAgent ?? '', 'argocd-typescript'].join(' ').trim();
    this.#attempts = options.attempts ?? 1;
    this.#timeoutMs = options.timeoutMs;
    this.#exactIntegers = options.exactIntegers ?? true;
    this.#emptyItems = options.emptyItems ?? false;
  }

  /** The methods of a service. They throw {@link RpcError}; calls that stream responses start with the first read. */
  service<N extends ServiceName>(name: N): Services<ClientExtra>[N] {
    const methods: unknown[][] = serviceType(name).methods.map((type) => [type.tsName, this.#method(type)]);
    return Object.fromEntries(methods);
  }

  /** Asks the health service for the status of the server, or of one of its services. */
  async check(service = '', options: CallOptions = {}): Promise<HealthStatus> {
    const messages = [writeHealthRequest(service)];
    return only(this.#stream(HEALTH_CHECK, () => fromArray(messages), readHealth, options));
  }

  /** Ends all calls and closes the connections. */
  close(): Promise<void> {
    return this.#channel.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #method({ path, request, response, isClientStream, isServerStream, hasRequest }: MethodType) {
    const read = (bytes: Buffer): JsonObject => {
      const message = decodeMessage(() => decode(response, bytes, this.#exactIntegers));
      if (this.#emptyItems && message['items'] === null) message['items'] = [];
      return message;
    };
    const write = (message: object): Uint8Array => encodeMessage(() => encode(request, message));
    return (...args: unknown[]): unknown => {
      const [message = {}, options = {}] = hasRequest ? args : [{}, args[0]];
      if (typeof message !== 'object' || message === null)
        throw new ArgoError('INVALID_ARGUMENT', `${path} needs a message`);
      const timeoutMs = isClientStream || isServerStream ? undefined : this.#timeoutMs;
      const callOptions: CallOptions = { ...(timeoutMs && { timeoutMs }), ...Object(options) };
      const open = (): AsyncIterable<JsonObject> => {
        const messages = isStream(message)
          ? mapStream(message, (item) => write(Object(item)))
          : fromArray([write(message)]);
        return this.#stream(path, () => messages, read, callOptions);
      };
      if (isClientStream) return only(open());
      if (isServerStream) return this.#retryStream(open, callOptions);
      return this.#retry(() => only(open()), callOptions);
    };
  }

  #retry<T>(work: () => Promise<T>, { signal }: CallOptions): Promise<T> {
    return retry(work, { attempts: this.#attempts, delayMs: RETRY_DELAY, isRetryable, signal });
  }

  /** Tries again until the first response is there. */
  async *#retryStream(
    open: () => AsyncIterable<JsonObject>,
    options: CallOptions,
  ): AsyncGenerator<JsonObject> {
    const { iterator, first } = await this.#retry(async () => {
      const iterator = open()[Symbol.asyncIterator]();
      return { iterator, first: await iterator.next() };
    }, options);
    try {
      for (let next = first; next.done !== true; next = await iterator.next()) yield next.value;
    } finally {
      await iterator.return?.();
    }
  }

  async *#stream<T>(
    path: string,
    messages: () => AsyncIterable<Uint8Array>,
    read: (bytes: Buffer) => T,
    options: CallOptions,
  ): AsyncGenerator<T> {
    const scope = new CallScope(options.timeoutMs, options.signal);
    const { signal, deadline } = scope;
    try {
      const headers = headersOf(await orAborted(signal, this.#metadata()), options.metadata);
      headers['user-agent'] = [this.#userAgent];
      if (deadline !== undefined) headers['grpc-timeout'] = [timeoutHeader(deadline - Date.now())];
      const responses = this.#channel.call({
        path,
        messages: messages(),
        headers,
        signal,
        onHeader: options.onHeader ?? (() => {}),
        onTrailer: options.onTrailer ?? (() => {}),
      });
      for await (const response of responses) yield read(response);
    } finally {
      scope.end();
    }
  }
}

/** Splits `host:port`. */
function parseAddress(address: string): Endpoint | { path: string } {
  if (address.startsWith('unix:')) return { path: address.slice(5).replace(/^\/\/(?=\/)/, '') };
  const match = /^(?:\[([^\]]+)\]|([^:/[\]]+)|([0-9a-fA-F:.]+))(?::(\d{1,5}))?$/.exec(address);
  const host = match?.[1] ?? match?.[2] ?? match?.[3];
  if (host === undefined)
    throw new ArgoError('INVALID_ARGUMENT', `invalid server address ${JSON.stringify(address)}`);
  return { host, port: Number(match?.[4] ?? 443) };
}

function headersOf(...sources: (MetadataInit | undefined)[]): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  for (const source of sources)
    for (const [name, values] of new Metadata(source)) {
      const invalid = values.find((value) => !isSendable(name, value));
      if (invalid !== undefined)
        throw new RpcError(Status.Internal, `header key ${JSON.stringify(name)} or its value cannot be sent`);
      headers[name] = [...(headers[name] ?? []), ...values];
    }
  return headers;
}

const isRetryable = (error: unknown): boolean =>
  error instanceof RpcError &&
  (error.status === Status.Unavailable || error.status === Status.ResourceExhausted);

/** The only response of a call that does not stream. */
async function only<T>(responses: AsyncIterable<T>): Promise<T> {
  const received: T[] = [];
  for await (const response of responses) {
    if (received.length > 0)
      throw cardinality('expected <EOF> for non server-streaming RPCs, but received another message');
    received.push(response);
  }
  const [response] = received;
  if (response === undefined) throw cardinality('received no response message from non-server-streaming RPC');
  return response;
}

const cardinality = (problem: string): RpcError =>
  new RpcError(Status.Internal, `cardinality violation: ${problem}`);

const isStream = (value: object): value is AsyncIterable<unknown> => Symbol.asyncIterator in value;

async function* fromArray<T>(items: readonly T[]): AsyncGenerator<T> {
  yield* items;
}

async function* mapStream<T, R>(source: AsyncIterable<T>, change: (item: T) => R): AsyncGenerator<R> {
  for await (const item of source) yield change(item);
}
