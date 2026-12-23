/** Requests to the REST API of the API server. */
import { ArgoError, type ArgoErrorCode, isArgoError } from '../../errors.ts';
import { getNumber, getObject, getString, parseJson, stringifyJson } from '../../json/index.ts';
import { readEvents } from './event-stream.ts';

/** Values for the query of a request. Lists become repeated parameters; undefined values are left out. */
export type Query = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;

/** What a request may carry besides its path. */
export interface RequestOptions {
  query?: Query;
  signal?: AbortSignal | undefined;
}

/** The API server has answered with an error, or it did not answer. */
export class RequestError extends ArgoError {
  /** The HTTP status. 0 when there was no answer. */
  readonly status: number;

  constructor(code: ArgoErrorCode, message: string, status: number, options?: ErrorOptions) {
    super(code, message, options);
    this.name = 'RequestError';
    this.status = status;
  }
}

// By the codes of gRPC, which the API server sends in the body of its errors.
const CODES_OF_GRPC: Readonly<Record<number, ArgoErrorCode>> = {
  3: 'INVALID_ARGUMENT',
  4: 'TIMEOUT',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  9: 'FAILED_PRECONDITION',
  10: 'CONFLICT',
  12: 'UNIMPLEMENTED',
  14: 'UNAVAILABLE',
  16: 'UNAUTHENTICATED',
};
const CODES_OF_HTTP: Readonly<Record<number, ArgoErrorCode>> = {
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'TIMEOUT',
};

/** Builds a path. Every inserted value is escaped, so that names cannot add segments or parameters. */
export function path(parts: TemplateStringsArray, ...values: readonly string[]): string {
  // Browsers resolve these two even when they are escaped.
  if (values.some((value) => value === '.' || value === '..'))
    throw new RequestError('INVALID_ARGUMENT', 'This is no name', 0);
  return parts.reduce((result, part, index) => result + encodeURIComponent(values[index - 1] ?? '') + part);
}

/** The query string for some parameters, with its question mark, or nothing when there are none. */
export function queryString(query: Query = {}): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (typeof value === 'object') for (const item of value) search.append(name, item);
    else search.append(name, String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

/** True when an error only says that nobody waits for the result any more. */
export const isAborted = (error: unknown): boolean => isArgoError(error, 'ABORTED');

/** Options for {@link ApiClient}. */
export interface ApiClientOptions {
  /** The path below which the server is reachable, with slashes at both ends: `/` or `/argocd/`. */
  base: string;
  fetch?: typeof fetch;
  /** Called when the server wants a login. */
  onUnauthenticated?: () => void;
}

/** Sends requests and turns failures into {@link RequestError}s. The session is a cookie that scripts cannot read. */
export class ApiClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #onUnauthenticated: (() => void) | undefined;

  constructor({ base, fetch: send, onUnauthenticated }: ApiClientOptions) {
    this.#base = base;
    this.#fetch = send ?? ((input, init) => fetch(input, init));
    this.#onUnauthenticated = onUnauthenticated;
  }

  /** The address of an API path, for links and downloads. */
  url(apiPath: string, query?: Query): string {
    return `${this.#base}api${apiPath}${queryString(query)}`;
  }

  get<T>(apiPath: string, options?: RequestOptions): Promise<T> {
    return this.#json('GET', apiPath, undefined, options);
  }

  post<T>(apiPath: string, body: unknown, options?: RequestOptions): Promise<T> {
    return this.#json('POST', apiPath, body, options);
  }

  put<T>(apiPath: string, body: unknown, options?: RequestOptions): Promise<T> {
    return this.#json('PUT', apiPath, body, options);
  }

  delete<T>(apiPath: string, options?: RequestOptions): Promise<T> {
    return this.#json('DELETE', apiPath, undefined, options);
  }

  /** The messages of a server stream. Ends when the server ends it; fails when the connection breaks. */
  async *stream<T>(apiPath: string, options: RequestOptions = {}): AsyncGenerator<T, void, undefined> {
    const response = await this.#send('GET', apiPath, undefined, options, 'text/event-stream');
    if (response.body === null) return;
    try {
      for await (const data of readEvents(response.body)) {
        const message = parseJson(data);
        const failure = getObject(message, 'error');
        if (failure) throw this.#failed(getNumber(failure, 'http_code') ?? 500, failure);
        const result = getObject(message, 'result');
        // The type is what the route promises; the server is trusted to keep to its own messages.
        if (result) yield result as T;
      }
    } catch (error) {
      throw translated(error, options.signal);
    }
  }

  async #json<T>(verb: string, apiPath: string, body: unknown, options: RequestOptions = {}): Promise<T> {
    const response = await this.#send(verb, apiPath, body, options, 'application/json');
    try {
      // Objects are sent back as they came, so large numbers in them must stay exact.
      return parseJson(await response.text()) as T;
    } catch (error) {
      throw translated(error, options.signal);
    }
  }

  async #send(
    verb: string,
    apiPath: string,
    body: unknown,
    { query, signal }: RequestOptions,
    accept: string,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: accept };
    // The server refuses changes without this type, which keeps forms of other sites from sending any.
    if (verb !== 'GET') headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await this.#fetch(this.url(apiPath, query), {
        method: verb,
        headers,
        credentials: 'same-origin',
        ...(body === undefined ? {} : { body: stringifyJson(body) }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw translated(error, signal);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => '');
    throw this.#failed(response.status, parsed(text) ?? { message: plainMessage(text, response) });
  }

  #failed(status: number, body: object): RequestError {
    const code = CODES_OF_GRPC[getNumber(body, 'code') ?? getNumber(body, 'grpc_code') ?? -1];
    const message = getString(body, 'message') || getString(body, 'error') || `HTTP status ${status}`;
    const error = new RequestError(code ?? CODES_OF_HTTP[status] ?? 'INTERNAL', message, status);
    if (error.code === 'UNAUTHENTICATED') this.#onUnauthenticated?.();
    return error;
  }
}

function parsed(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Proxies answer with pages of HTML, which help nobody. */
const plainMessage = (text: string, response: Response): string =>
  text === '' || text.trimStart().startsWith('<')
    ? `The server answered with status ${response.status} ${response.statusText}`.trim()
    : text.trim().slice(0, 1000);

function translated(error: unknown, signal: AbortSignal | undefined): ArgoError {
  if (error instanceof ArgoError) return error;
  if (signal?.aborted) return new ArgoError('ABORTED', 'The request was cancelled', { cause: error });
  if (error instanceof SyntaxError)
    return new RequestError('INTERNAL', 'The server sent an answer that is not JSON', 0, { cause: error });
  return new RequestError('UNAVAILABLE', 'The server cannot be reached', 0, { cause: error });
}
