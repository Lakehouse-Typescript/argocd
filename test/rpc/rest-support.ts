/** Sends the same REST requests to our gateway and to the original's, with services that only answer what they are told. */
import { request as sendRequest } from 'node:http';
import type { JsonObject } from '../../src/json/index.ts';
import { apiHandlers, tokenCookies } from '../../src/rpc/api-handlers.ts';
import type { ServerCall } from '../../src/rpc/call.ts';
import { decode, encode } from '../../src/rpc/codec.ts';
import { Dispatcher, type ServiceImplementations } from '../../src/rpc/dispatch.ts';
import type { HttpHandler } from '../../src/rpc/http.ts';
import { type MethodType, serviceTypes } from '../../src/rpc/schema.ts';
import { RpcServer } from '../../src/rpc/server.ts';
import { RpcError } from '../../src/rpc/status.ts';
import { rawPath, unescapePath } from '../../src/rpc/url.ts';

/** What a service answers. */
export interface Reply {
  /** Encoded messages in base64. */
  readonly messages?: readonly string[];
  readonly code?: number;
  readonly message?: string;
  readonly details?: readonly { typeUrl: string; value: string }[];
  readonly headers?: Readonly<Record<string, string>>;
}

/** The reply of a case that has none. */
export const EMPTY_MESSAGE: Reply = { messages: [''] };

/** One request and how the server is set up for it. */
export interface RestCase {
  readonly method: string;
  readonly target: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly gzip?: boolean;
  readonly rootPath?: string;
  readonly secure?: boolean;
  readonly redirect?: boolean;
  readonly reply?: Reply;
}

/** What came back, and what the service got. */
export interface RestResult {
  readonly status: number;
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly body: Buffer;
  readonly call: { path: string; messages: JsonObject[]; metadata: JsonObject } | undefined;
}

/** The whole request as text, for the Go oracle. */
export function requestText({ method, target, headers = {}, body }: RestCase): string {
  const lines = Object.entries({ Host: 'localhost', ...headers }).map(
    ([name, value]) => `${name}: ${value}\r\n`,
  );
  const length = body === undefined ? '' : `Content-Length: ${Buffer.byteLength(body)}\r\n`;
  return `${method} ${target} HTTP/1.1\r\n${lines.join('')}${length}Connection: close\r\n\r\n${body ?? ''}`;
}

/** Methods of the API server, which have REST routes. */
export const restMethods = (): MethodType[] =>
  serviceTypes().flatMap(({ methods }) => methods.filter(({ routes }) => routes.length > 0));

/** Our server with services that give the reply of the current case. */
export class RestStub {
  #reply: Reply = {};
  #call: RestResult['call'];
  readonly #servers: RpcServer[] = [];
  readonly #ports = new Map<string, number>();

  readonly #services: ServiceImplementations = Object.fromEntries(
    serviceTypes()
      .filter(({ methods }) => methods.some(({ routes }) => routes.length > 0))
      .map(({ name, methods }) => [
        name,
        Object.fromEntries(methods.map((method) => [method.tsName, this.#implement(method)])),
      ]),
  );

  #implement(method: MethodType) {
    return (...args: (JsonObject | AsyncIterable<JsonObject> | ServerCall)[]) => {
      const call = args.at(-1) as ServerCall;
      const request = args.length > 1 ? args[0] : {};
      const answers = this.#answers(method, request as JsonObject | AsyncIterable<JsonObject>, call);
      if (method.isServerStream) return answers;
      return answers.next().then(({ value }) => value);
    };
  }

  async *#answers(
    method: MethodType,
    request: JsonObject | AsyncIterable<JsonObject>,
    call: ServerCall,
  ): AsyncGenerator<JsonObject> {
    const messages: JsonObject[] = [];
    if (Symbol.asyncIterator in request) {
      for await (const message of request as AsyncIterable<JsonObject>) messages.push(message);
    } else messages.push(request);
    this.#call = { path: method.path, messages, metadata: Object.fromEntries(call.metadata) };
    const { messages: replies = [], code = 0, message = '', details = [], headers = {} } = this.#reply;
    for (const [name, value] of Object.entries(headers)) call.headers.set(name, value);
    if (code !== 0 && !method.isServerStream)
      throw new RpcError(code, message, { details: details.map(toDetail) });
    for (const reply of replies) yield decode(method.response, Buffer.from(reply, 'base64'));
    if (code !== 0) throw new RpcError(code, message, { details: details.map(toDetail) });
  }

  /** Sends one request. */
  async ask(test: RestCase): Promise<RestResult> {
    this.#reply = test.reply ?? EMPTY_MESSAGE;
    this.#call = undefined;
    const response = await send(await this.#start(test), test);
    return { ...response, call: this.#call };
  }

  /** The port of the server with the options of a case. */
  async #start({ rootPath = '', gzip = false, secure = false, redirect = false }: RestCase): Promise<number> {
    const key = [rootPath, gzip, secure, redirect].join();
    const known = this.#ports.get(key);
    if (known !== undefined) return known;
    const dispatcher = new Dispatcher({ services: this.#services });
    const handlers = apiHandlers({
      dispatcher,
      rootPath,
      gzip,
      handlers: Object.fromEntries(
        ['/api/webhook', '/terminal', '/extensions/', '/'].map((name) => [name, echo(name)]),
      ),
      onResponse: tokenCookies({ baseHref: rootPath, isSecure: secure }),
    });
    const server = new RpcServer({ dispatcher, http: redirect ? handlers.redirect : handlers.http });
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    if (typeof address === 'string') throw new Error('no port');
    this.#ports.set(key, address.port);
    this.#servers.push(server);
    return address.port;
  }

  async close(): Promise<void> {
    await Promise.all(this.#servers.map((server) => server.close(0)));
  }
}

/** Answers with its name and the path. */
const echo =
  (name: string): HttpHandler =>
  (request, response) => {
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end(`${name} got ${unescapePath(rawPath(request))}`);
  };

const toDetail = ({ typeUrl, value }: { typeUrl: string; value: string }) => ({
  typeUrl,
  value: Buffer.from(value, 'base64'),
});

function send(port: number, { method, target, headers, body }: RestCase): Promise<Omit<RestResult, 'call'>> {
  return new Promise((resolve, reject) => {
    const all = {
      Host: 'localhost',
      ...headers,
      ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
    };
    const request = sendRequest({
      port,
      host: '127.0.0.1',
      method,
      path: target,
      headers: all,
      agent: false,
    });
    request.on('error', reject);
    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const pairs: [string, string][] = [];
        for (let i = 0; i + 1 < response.rawHeaders.length; i += 2)
          pairs.push([response.rawHeaders[i]!.toLowerCase(), response.rawHeaders[i + 1]!]);
        resolve({ status: response.statusCode ?? 0, headers: pairs, body: Buffer.concat(chunks) });
      });
    });
    request.end(body);
  });
}

/** Encodes a message for a {@link Reply}. */
export const wire = (method: MethodType, message: JsonObject): string =>
  encode(method.response, message).toString('base64');
