/** Requests to the APIs of SCM providers and plugins, with limits for time, size and the number of pages. */
import { ArgoError, errorMessage } from '../../errors.ts';
import { type HttpRequest, readBody, sendRequest, type TlsSettings } from '../../git/http.ts';
import type { ProxySettings } from '../../git/proxy.ts';
import { queryEscape } from '../../gotemplate/url.ts';
import { compareStrings } from '../../json/index.ts';
import { parseGoJson } from '../go-json.ts';

const USER_AGENT = 'argocd-applicationset';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
const MAX_PAGES = 10_000;

/** How to reach a server. */
export interface ScmConnection {
  readonly tls?: TlsSettings;
  readonly proxy?: ProxySettings;
}

/** A complete answer to a request. */
export interface ScmAnswer {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  /** The status with its reason, for example `404 Not Found`. */
  readonly statusText: string;
  /** Header fields by lower-case name. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly text: string;
}

/** Sends a request and reads the whole answer, whatever its status is. */
export async function requestText(request: HttpRequest): Promise<ScmAnswer> {
  const { method = 'GET', headers, timeoutMs = REQUEST_TIMEOUT_MS } = request;
  const response = await sendRequest({
    ...request,
    headers: { 'user-agent': USER_AGENT, ...headers },
    timeoutMs,
  });
  const { status, statusText, url } = response;
  const text = (await readBody(response, MAX_ANSWER_BYTES)).toString('utf8');
  return { method, url, status, statusText, headers: response.headers, text };
}

/** Parameters of a URL; those that are `undefined` are left out. */
export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

/** Told about every request, for metrics. `answer` is missing when there was none. */
export type RequestObserver = (
  request: { readonly method: string; readonly path: string },
  seconds: number,
  answer: ScmAnswer | undefined,
) => void;

/** Options of {@link ApiClient}. */
export interface ApiOptions {
  /** Paths are relative to it, so it usually ends with a slash. */
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly connection?: ScmConnection;
  readonly signal: AbortSignal | undefined;
  readonly observer?: RequestObserver | undefined;
}

/** Sends requests to one API. */
export class ApiClient {
  readonly #options: ApiOptions;

  constructor(options: ApiOptions) {
    this.#options = options;
  }

  /** Ends all requests. */
  get signal(): AbortSignal | undefined {
    return this.#options.signal;
  }

  /** Sends a request without a body. `path` must be escaped, `query` is escaped here. */
  async get(path: string, query: Query = {}, options: Partial<HttpRequest> = {}): Promise<ScmAnswer> {
    const { baseUrl, headers, connection, signal, observer } = this.#options;
    const url = `${joinUrl(baseUrl, path)}${formatQuery(query)}`;
    const { method = 'GET' } = options;
    const start = performance.now();
    let answer: ScmAnswer | undefined;
    try {
      answer = await requestText({
        ...connection,
        ...options,
        url,
        headers: { ...headers, ...options.headers },
        signal,
      });
      return answer;
    } finally {
      observer?.({ method, path: new URL(url).pathname }, (performance.now() - start) / 1000, answer);
    }
  }
}

const joinUrl = (base: string, path: string): string =>
  path === '' ? base : `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;

function formatQuery(query: Query): string {
  const parts = Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([name, value]) => `${queryEscape(name)}=${queryEscape(String(value))}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/** Escapes a segment of a path as `url.PathEscape` of Go does. */
export const pathEscape = (text: string): string =>
  encodeURIComponent(text)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%(24|26|2B|3A|3D|40)/g, decodeURIComponent);

/** Escapes a path with its slashes. */
export const pathEscapeAll = (path: string): string => path.split('/').map(pathEscape).join('/');

/**
 * The JSON value of an answer.
 *
 * @param isStream The client of the original decodes the answer as a stream, which has other errors at its end.
 */
export function answerJson({ text }: Pick<ScmAnswer, 'text'>, { isStream = false } = {}): unknown {
  try {
    return parseGoJson(text, isStream);
  } catch (error) {
    throw new ArgoError('UNAVAILABLE', errorMessage(error), { cause: error });
  }
}

/** True for an answer without content. */
export const isEmptyAnswer = ({ text }: Pick<ScmAnswer, 'text'>): boolean => text.trim() === '';

/** One page of a list, and where the next one starts. */
export interface Page<T, Position> {
  readonly items: readonly T[];
  readonly next: Position | undefined;
}

/** Reads all pages of a list, one after the other. */
export async function allPages<T, Position>(
  read: (position: Position | undefined) => Promise<Page<T, Position>>,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<Position>();
  let position: Position | undefined;
  for (let count = 0; count < MAX_PAGES; count++) {
    const page = await read(position);
    for (const item of page.items) items.push(item);
    if (page.next === undefined) return items;
    if (seen.has(page.next)) throw new ArgoError('UNAVAILABLE', 'the server repeated a page cursor');
    seen.add(page.next);
    position = page.next;
  }
  throw new ArgoError('UNAVAILABLE', `the server answered with more than ${MAX_PAGES} pages`);
}
