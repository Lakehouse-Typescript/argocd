/** An API server that gives fixed answers and remembers what it was asked. */
import { stringifyJson } from '../../../src/json/index.ts';
import type { HttpHandler } from '../../../src/rpc/http.ts';
import {
  apiHandlers,
  Dispatcher,
  decode,
  encode,
  HealthService,
  type Method,
  RpcError,
  RpcServer,
  type ServerCall,
  Status,
  toJson,
} from '../../../src/rpc/index.ts';
import { type MethodType, serviceTypes } from '../../../src/rpc/schema.ts';

/** An answer: a message, the messages of a stream, or an error. */
export type Answer = object | readonly object[] | OpenStream | Failure;

/** The messages of a stream that does not end. */
export class OpenStream {
  readonly messages: readonly object[];

  constructor(messages: readonly object[]) {
    this.messages = messages;
  }
}

/** An error as an answer. */
export class Failure {
  readonly code: keyof typeof Status;
  readonly message: string;

  constructor(code: keyof typeof Status, message: string) {
    this.code = code;
    this.message = message;
  }
}

/**
 * Answers by the name of the method, `ApplicationService/Get`; functions get the request, the number of the call and the
 * address of the server.
 */
export type Answers = Readonly<
  Record<string, Answer | ((request: Record<string, unknown>, call: number, address: string) => Answer)>
>;

/** One call: method, custom metadata and the JSON of the request. */
export type Call = readonly [method: string, metadata: string, ...requests: string[]];

/** What the server answers to a plain HTTP request. `{server}` stands for its address. */
export interface Page {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** A page, or a function of the address with its query and the body of the request. */
export type PageAnswer = Page | ((url: URL, body: string) => Page);

interface ServerOptions {
  readonly tls?: { readonly cert: string; readonly key: string } | undefined;
  /** Pages by their path. */
  readonly pages?: Readonly<Record<string, PageAnswer>> | undefined;
}

/** The server. It must be closed. */
export class ScriptedServer {
  readonly calls: Call[] = [];
  readonly #answers: Answers;
  readonly #server: RpcServer;
  readonly #counts = new Map<string, number>();
  port = 0;

  private constructor(answers: Answers, { tls, pages = {} }: ServerOptions) {
    this.#answers = answers;
    const methods = serviceTypes().flatMap(({ methods }) => methods.map((type) => this.#method(type)));
    const dispatcher = new Dispatcher({
      services: {},
      methods: [...methods, ...new HealthService().methods],
    });
    const { http } = apiHandlers({ dispatcher });
    const answerPage: HttpHandler = async (request, response) => {
      const url = new URL(request.url ?? '', `http://${this.address}`);
      const answer = pages[url.pathname];
      if (answer === undefined) return http(request, response);
      let body = '';
      for await (const piece of request) body += piece;
      const { cookie = '' } = request.headers;
      this.calls.push([`${request.method} ${url.pathname}`, `cookie: ${cookie}`, body]);
      const page = typeof answer === 'function' ? answer(url, body) : answer;
      response.writeHead(page.status ?? 200, page.headers);
      response.end((page.body ?? '').replaceAll('{server}', this.address));
    };
    this.#server = new RpcServer({ dispatcher, http: answerPage, ...(tls !== undefined && { tls }) });
  }

  static async start(answers: Answers, options: ServerOptions = {}): Promise<ScriptedServer> {
    const server = new ScriptedServer(answers, options);
    const address = await server.#server.listen({ port: 0, host: '127.0.0.1' });
    if (typeof address === 'string') throw new Error('not a TCP port');
    server.port = address.port;
    return server;
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  async close(): Promise<void> {
    await this.#server.close(0);
  }

  #method(type: MethodType): Method {
    const { path, isClientStream, isServerStream, request, response } = type;
    const name = path.slice(path.indexOf('.') + 1);
    const reply = async (message: unknown, call: ServerCall): Promise<Answer> => {
      const requests = await readAll(message);
      this.calls.push([name, customMetadata(call), ...requests.map((item) => toJson(request, item))]);
      const answer = this.#answer(name, requests[0] ?? {});
      if (answer instanceof Failure) throw new RpcError(Status[answer.code], answer.message);
      return answer;
    };
    return {
      path,
      isClientStream,
      isServerStream,
      decode: (bytes) => decode(request, bytes),
      encode: (message) => encode(response, message),
      handle: isServerStream
        ? async function* (message, call) {
            const answer = await reply(message, call);
            if (Array.isArray(answer)) yield* answer;
            else if (answer instanceof OpenStream) {
              yield* answer.messages;
              await aborted(call.signal);
            } else throw new Error(`${name} needs a list of messages`);
          }
        : reply,
    };
  }

  #answer(name: string, request: object): Answer {
    const answer = this.#answers[name];
    if (answer === undefined) return new Failure('Unimplemented', `${name} is not part of the test`);
    if (typeof answer !== 'function') return answer;
    const count = this.#counts.get(name) ?? 0;
    this.#counts.set(name, count + 1);
    return answer({ ...request }, count, this.address);
  }
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

async function readAll(message: unknown): Promise<object[]> {
  if (typeof message !== 'object' || message === null) return [];
  if (!(Symbol.asyncIterator in message)) return [message];
  const items: object[] = [];
  for await (const item of message as AsyncIterable<object>) items.push(item);
  return items;
}

/** Metadata of the transport, which may differ. */
const TRANSPORT =
  /^(?:user-agent|content-type|te|grpc-.*|:.*|host|connection|content-length|transfer-encoding|x-retry-attempt|x-grpc-web|accept.*)$/;

const customMetadata = ({ metadata }: ServerCall): string =>
  stringifyJson(Object.fromEntries([...metadata].filter(([name]) => !TRANSPORT.test(name))));
