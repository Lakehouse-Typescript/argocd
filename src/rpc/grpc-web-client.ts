/** Makes calls in the gRPC-Web format on HTTP/1, for servers behind proxies that do not know HTTP/2. */
import { type IncomingMessage, request as sendRequest } from 'node:http';
import { errorMessage } from '../errors.ts';
import { orAborted, untilAborted } from './call.ts';
import { type Channel, type ChannelCall, type ConnectOptions, checkStatus, connectTo } from './channel.ts';
import { frame, readFrames, TRAILER_FLAG, writeTo } from './frames.ts';
import { Metadata } from './metadata.ts';
import { RpcError, Status } from './status.ts';

/** Options of {@link GrpcWebChannel}. */
export interface GrpcWebChannelOptions extends ConnectOptions {
  /** The header `Host`. */
  authority: string;
  /** Path below which the server is, without slashes at the ends. */
  rootPath: string;
  maxMessageSize: number;
}

/** Calls over gRPC-Web. Every call has its own connection. */
export class GrpcWebChannel implements Channel {
  readonly #options: GrpcWebChannelOptions;
  readonly #closed = new AbortController();

  constructor(options: GrpcWebChannelOptions) {
    this.#options = options;
  }

  async *call(call: ChannelCall): AsyncGenerator<Buffer> {
    const stop = new AbortController();
    const signal = AbortSignal.any([call.signal, this.#closed.signal, stop.signal]);
    const failure: { error?: unknown } = {};
    try {
      const response = await this.#send(call, signal, failure);
      yield* this.#receive(call, response);
    } catch (error) {
      if (call.signal.aborted) throw call.signal.reason;
      if ('error' in failure) throw failure.error;
      if (error instanceof RpcError) throw error;
      throw new RpcError(Status.Unknown, errorMessage(error), { cause: error });
    } finally {
      stop.abort();
    }
  }

  async #send(
    { path, headers, messages }: ChannelCall,
    signal: AbortSignal,
    failure: { error?: unknown },
  ): Promise<IncomingMessage> {
    const { authority, rootPath } = this.#options;
    const socket = await connectTo(this.#options, 'http/1.1', signal);
    const target = `${rootPath === '' ? '' : `/${rootPath}`}${path}`;
    const request = sendRequest({
      createConnection: () => socket,
      method: 'POST',
      path: target,
      // Errors come in headers and can be long.
      maxHeaderSize: 1024 * 1024,
      headers: { ...headers, host: authority, 'content-type': 'application/grpc-web+proto' },
      signal,
    });
    const answered = new Promise<IncomingMessage>((resolve, reject) => {
      request.once('response', resolve);
      // Stays, because the request may fail again after that.
      request.on('error', reject);
    });
    sendAll(request, messages, signal).catch((error: unknown) => {
      if (signal.aborted || request.destroyed) return;
      failure.error = error;
      request.destroy(new Error(errorMessage(error)));
    });
    const response = await orAborted(signal, answered);
    response.on('error', () => {});
    if (response.statusCode === 200) return response;
    const url = `${this.#options.tls === undefined ? 'http' : 'https'}://${authority}${target}`;
    throw new RpcError(Status.Unknown, `POST ${url} failed with status code ${response.statusCode}`);
  }

  async *#receive(call: ChannelCall, response: IncomingMessage): AsyncGenerator<Buffer> {
    const headers = new Metadata();
    for (const [name, values] of Object.entries(response.headersDistinct))
      if (values !== undefined) headers.append(name, ...values);
    call.onHeader(headers);
    // A call that fails early has its status in the headers.
    if ((headers.get('grpc-status') ?? '0') !== '0') checkStatus(headers);
    for await (const { flag, message } of readFrames(response, this.#options.maxMessageSize)) {
      if (flag < TRAILER_FLAG) {
        yield message;
        continue;
      }
      const trailers = parseTrailers(message.toString('latin1'));
      call.onTrailer(trailers);
      checkStatus(trailers);
      return;
    }
    if (!headers.has('grpc-status')) throw new RpcError(Status.Unknown, 'unexpected EOF');
  }

  close(): Promise<void> {
    this.#closed.abort(new RpcError(Status.Canceled, 'grpc: the client connection is closing'));
    return Promise.resolve();
  }
}

async function sendAll(
  request: ReturnType<typeof sendRequest>,
  messages: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  for await (const message of untilAborted(signal, messages)) await writeTo(request, frame(message));
  request.end();
}

function parseTrailers(text: string): Metadata {
  const trailers = new Metadata();
  for (const line of text.split('\r\n')) {
    const at = line.indexOf(':');
    if (at > 0) trailers.append(line.slice(0, at), line.slice(at + 1).trim());
  }
  return trailers;
}
