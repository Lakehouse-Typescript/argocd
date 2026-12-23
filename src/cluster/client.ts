/** Client for the Kubernetes API: the verbs of client-go's dynamic client with its limits, retries and messages. */

import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { sleep } from '../async.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { getArray, getString, isObject, type JsonObject, parseJson, stringifyJson } from '../json/index.ts';
import { type KubernetesObject, nameOf, namespaceOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ApiResource, PropagationPolicy } from '../sync/types.ts';
import { errorFromResponse, isExpired } from './api-error.ts';
import type { ClusterConnection, Impersonation } from './config.ts';
import { type ExecOptions, type ExecSession, openExec } from './exec.ts';
import { RateLimiter } from './rate-limiter.ts';
import { type ConnectionTimeouts, type HttpResponse, isConnectionReset, Transport } from './transport.ts';
import { readWatchEvents, type WatchEvent, watchForever } from './watch.ts';

/**
 * How the API server serves a kind. An `ApiResource` from discovery fits. With `namespaced: true` a missing namespace
 * is an error before any request is sent.
 */
export type ResourceType = Pick<ApiResource, 'group' | 'version' | 'name'> & { namespaced?: boolean };

/** Options of {@link KubeClient}. */
export interface KubeClientOptions {
  /**
   * Sent as `User-Agent`. The API server takes the part before the first slash as the name of the field manager for
   * writes that do not name one, so controllers should use the names of the original here, such as
   * `argocd-application-controller`.
   */
  userAgent?: string;
  /**
   * Requests per second on average, 50 by default. Watches do not count. The kinds of Argo CD have a limit of their
   * own: the original has one client for them and another one for the rest.
   */
  qps?: number;
  /** Requests at once, twice the `qps` by default. */
  burst?: number;
  timeouts?: Partial<ConnectionTimeouts>;
  /** Asks the server to give up after this time. Not sent by default. */
  serverTimeoutSeconds?: number;
  /** Extra attempts for every kind of request after failures, on top of what the server asks for. None by default. */
  retry?: { attempts: number; delayMs: number };
  impersonate?: Impersonation;
  /**
   * Names the resource in the errors for answers that do not say what is wrong, like kubectl. Other clients of the
   * original do not.
   */
  namesResources?: boolean;
  /** Called for every request that was sent, for metrics. */
  onRequest?: ((request: SentRequest) => void) | undefined;
  /** Measures all requests, whoever sends them. */
  metrics?: ClientMetrics | undefined;
  /** Receives the warnings of the API server, for example about deprecated versions. */
  onWarning?: ((text: string) => void) | undefined;
  logger?: Logger;
}

/** A request with what came of it. */
export interface SentRequest {
  method: string;
  /** Path without query. */
  path: string;
  query: Readonly<ApiRequest['query']>;
  body: unknown;
  /** 0 when there was no answer. */
  statusCode: number;
}

/** Options every request has. */
export interface RequestOptions {
  signal?: AbortSignal | undefined;
}

/** Options of reads of one object. */
export interface GetOptions extends RequestOptions {
  namespace?: string;
  subresource?: string;
  resourceVersion?: string;
}

/** What to list or watch. */
export interface SelectOptions extends RequestOptions {
  /** All namespaces when it is missing or empty. */
  namespace?: string;
  labelSelector?: string;
  fieldSelector?: string;
  resourceVersion?: string;
}

/** Options of {@link KubeClient.list}. */
export interface ListOptions extends SelectOptions {
  /** Most objects to return; the answer then has a `continue` token for the next chunk. */
  limit?: number;
  continue?: string;
  resourceVersionMatch?: 'Exact' | 'NotOlderThan';
}

/** Options of {@link KubeClient.watch}. */
export interface WatchOptions extends SelectOptions {
  /** Asks for BOOKMARK events. */
  allowBookmarks?: boolean;
  /** After which the server ends the watch. */
  timeoutSeconds?: number;
}

/** A list of objects. */
export interface KubernetesList {
  items: KubernetesObject[];
  /** From where a watch can continue. */
  resourceVersion: string;
  /** Token for the next chunk, empty at the end. */
  continue: string;
  remainingItemCount?: number;
}

/** Options every write has. */
export interface WriteOptions extends RequestOptions {
  /** Of the object by default. */
  namespace?: string;
  subresource?: string;
  /** Validate and admit the change on the server without storing it. */
  dryRun?: boolean;
  fieldManager?: string;
  /** What the server does with unknown and duplicate fields; by default it warns. */
  fieldValidation?: 'Strict' | 'Warn' | 'Ignore';
}

/** Kind of a patch, named like in `kubectl patch --type`, or `apply` for server-side apply. */
export type PatchType = 'json' | 'merge' | 'strategic' | 'apply';

/** Options of {@link KubeClient.patch}. */
export interface PatchOptions extends WriteOptions {
  /** For server-side applies: take over fields that belong to other managers. */
  force?: boolean;
}

/** Options of {@link KubeClient.delete}. */
export interface DeleteOptions extends RequestOptions {
  namespace?: string;
  subresource?: string;
  propagationPolicy?: PropagationPolicy;
  gracePeriodSeconds?: number;
  /** Delete only this very object, or only this version of it. */
  preconditions?: { uid?: string; resourceVersion?: string };
  dryRun?: boolean;
}

/** Options of {@link KubeClient.logs}. */
export interface LogOptions extends RequestOptions {
  container?: string;
  follow?: boolean;
  /** Log of the container that ran before the last restart. */
  previous?: boolean;
  timestamps?: boolean;
  sinceSeconds?: number;
  /** RFC 3339 time. */
  sinceTime?: string;
  tailLines?: number;
  limitBytes?: number;
}

/** A request to any path of the API server. */
export interface ApiRequest extends RequestOptions {
  /** `GET` by default. */
  method?: string;
  /** Starts with a slash; the caller escapes user input in it. */
  path: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Resource and name, for messages about answers without details. */
  target?: { group: string; resource: string; name: string } | undefined;
}

const PATCH_CONTENT_TYPES: Readonly<Record<PatchType, string>> = {
  json: 'application/json-patch+json',
  merge: 'application/merge-patch+json',
  strategic: 'application/strategic-merge-patch+json',
  apply: 'application/apply-patch+yaml',
};

const DEFAULT_TIMEOUTS: ConnectionTimeouts = {
  connectMs: 30_000,
  tlsHandshakeMs: 10_000,
  // The API server closes idle connections after 90 s. Be earlier, so that no write meets a closing connection.
  idleMs: 60_000,
};

/** Gets measurements. `host` is the name and port of the API server. The status code is 0 without an answer. */
export interface ClientMetrics {
  /** A request had to wait for the rate limit. */
  waited(host: string, request: SentRequest, milliseconds: number): void;
  /** The head of the answer has arrived, or there is none. */
  sent(host: string, request: SentRequest, milliseconds: number, bytes: number): void;
  /** A request is sent once more after this answer. */
  retried(host: string, request: SentRequest): void;
  /** The whole answer was read. */
  received(host: string, request: SentRequest, bytes: number): void;
}

/** Where the kinds of Argo CD are. */
const ARGO_PATH = '/apis/argoproj.io/';
const MAX_RETRIES = 10;
const MAX_RETRY_DELAY = 10_000;

/**
 * Talks to one API server. Failures answered by the server are {@link KubernetesApiError}s, failures to reach it have
 * the code `UNAVAILABLE`.
 */
export class KubeClient implements AsyncDisposable {
  /** URL of the API server. */
  readonly server: string;
  readonly #transport: Transport;
  readonly #limiter: RateLimiter;
  readonly #argoLimiter: RateLimiter;
  readonly #options: KubeClientOptions;
  readonly #headers: Record<string, string | string[]>;
  readonly #logger: Logger;
  readonly #closed: AbortController;
  readonly #connection: ClusterConnection;
  /** For the metrics. */
  readonly #host: string;

  /** @param parent Another client for the same connection, whose sockets are used too; see {@link derive}. */
  constructor(connection: ClusterConnection, options: KubeClientOptions = {}, parent?: KubeClient) {
    this.server = connection.server;
    this.#host = URL.parse(connection.server)?.host ?? '';
    this.#connection = connection;
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
    this.#closed = parent ? parent.#closed : new AbortController();
    this.#transport = parent
      ? parent.#transport
      : new Transport(connection, { ...DEFAULT_TIMEOUTS, ...options.timeouts });
    const qps = options.qps ?? 50;
    const burst = options.burst ?? 2 * qps;
    this.#limiter = new RateLimiter(qps, burst);
    this.#argoLimiter = new RateLimiter(qps, burst);
    const impersonate = options.impersonate ?? connection.impersonate;
    this.#headers = {
      'User-Agent': options.userAgent ?? 'argocd-typescript',
      ...(impersonate ? impersonationHeaders(impersonate) : {}),
    };
  }

  /**
   * A client that uses the same sockets, but has its own rate limit and can act on behalf of another user. Closing one
   * of the two closes both.
   */
  derive(
    options: Pick<KubeClientOptions, 'impersonate' | 'namesResources' | 'onRequest' | 'onWarning'> = {},
  ): KubeClient {
    return new KubeClient(this.#connection, { ...this.#options, ...options }, this);
  }

  /** Aborts running requests and watches, and closes all connections. */
  close(): void {
    this.#closed.abort(new ArgoError('ABORTED', 'the client was closed'));
    this.#transport.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  /** Reads one object. */
  async get(type: ResourceType, name: string, options: GetOptions = {}): Promise<KubernetesObject> {
    const { namespace = '', subresource = '', resourceVersion, signal } = options;
    return this.#object({
      path: objectPath(type, namespace, name, subresource),
      query: { resourceVersion },
      target: this.#target(type, name),
      signal,
    });
  }

  /** Reads objects of one kind. Large lists should be read in chunks, see {@link listAll}. */
  async list(type: ResourceType, options: ListOptions = {}): Promise<KubernetesList> {
    const { namespace = '', signal, limit, resourceVersion, resourceVersionMatch } = options;
    const answer = await this.requestJson({
      path: collectionPath(type, namespace),
      query: {
        labelSelector: options.labelSelector,
        fieldSelector: options.fieldSelector,
        limit,
        continue: options.continue,
        resourceVersion,
        resourceVersionMatch,
      },
      target: this.#target(type, ''),
      signal,
    });
    return toList(answer);
  }

  /**
   * Reads objects of one kind in chunks of 500 by default. When the server has dropped the version the chunks belong
   * to, the rest comes as one full list, so an object can be seen twice.
   *
   * @param attempt Runs each request; the place to try again after failures.
   */
  async *listAll(
    type: ResourceType,
    options: ListOptions = {},
    attempt = (request: () => Promise<KubernetesList>): Promise<KubernetesList> => request(),
  ): AsyncGenerator<KubernetesList, void, undefined> {
    const { continue: _first, limit = 500, ...rest } = options;
    let token = options.continue ?? '';
    while (true) {
      let chunk: KubernetesList;
      try {
        const { resourceVersion: _version, resourceVersionMatch: _match, ...selection } = rest;
        const query = token === '' ? { ...rest, limit } : { ...selection, limit, continue: token };
        chunk = await attempt(() => this.list(type, query));
      } catch (error) {
        if (!isExpired(error) || token === '') throw error;
        yield await attempt(() => this.list(type, rest));
        return;
      }
      yield chunk;
      token = chunk.continue;
      if (token === '') return;
    }
  }

  /**
   * Watches objects of one kind until the server ends the connection. Throws a {@link KubernetesApiError} with status
   * 410 when the server no longer has the changes since `resourceVersion`. Leaving the loop closes the connection.
   */
  async *watch(type: ResourceType, options: WatchOptions = {}): AsyncGenerator<WatchEvent, void, undefined> {
    const { namespace = '', signal } = options;
    const response = await this.#exchange(
      {
        path: collectionPath(type, namespace),
        query: {
          watch: true,
          allowWatchBookmarks: options.allowBookmarks || undefined,
          labelSelector: options.labelSelector,
          fieldSelector: options.fieldSelector,
          resourceVersion: options.resourceVersion,
          timeoutSeconds: options.timeoutSeconds,
        },
        target: this.#target(type, ''),
        signal,
      },
      false,
    );
    try {
      yield* readWatchEvents(response.body);
    } catch (error) {
      if (this.#isAborted(signal)) throw new ArgoError('ABORTED', 'context canceled', { cause: error });
      // The server closing the connection in the middle of an event is a normal end of a watch.
      if (!isBrokenBody(error)) throw error;
    } finally {
      response.body.destroy();
    }
  }

  /** Watches from `resourceVersion` on and reconnects when a connection ends, see {@link watchForever}. */
  watchForever(
    type: ResourceType,
    options: SelectOptions & { resourceVersion: string },
  ): AsyncGenerator<WatchEvent, void, undefined> {
    const signal = options.signal ?? this.#closed.signal;
    return watchForever(
      (resourceVersion, limit) =>
        this.watch(type, { ...options, resourceVersion, allowBookmarks: true, signal: limit }),
      options.resourceVersion,
      signal,
    );
  }

  /** Creates an object, or a subresource such as `token` of the object named by `metadata.name`. */
  create(
    type: ResourceType,
    object: KubernetesObject,
    options: WriteOptions = {},
  ): Promise<KubernetesObject> {
    const namespace = options.namespace ?? namespaceOf(object);
    if (type.namespaced === true && namespace === '')
      throw invalid('an empty namespace may not be set during creation');
    const { subresource = '' } = options;
    const name = subresource === '' ? '' : nameOf(object);
    return this.#object({
      method: 'POST',
      path:
        subresource === '' ? collectionPath(type, namespace) : objectPath(type, namespace, name, subresource),
      query: writeQuery(options),
      body: object,
      target: this.#target(type, name),
      signal: options.signal,
    });
  }

  /** Replaces an object. With `metadata.resourceVersion` it fails with `CONFLICT` if somebody else changed it. */
  update(
    type: ResourceType,
    object: KubernetesObject,
    options: WriteOptions = {},
  ): Promise<KubernetesObject> {
    const name = nameOf(object);
    return this.#object({
      method: 'PUT',
      path: objectPath(type, options.namespace ?? namespaceOf(object), name, options.subresource),
      query: writeQuery(options),
      body: object,
      target: this.#target(type, name),
      signal: options.signal,
    });
  }

  /** Changes parts of an object. An `apply` patch creates it if needed and requires a `fieldManager`. */
  patch(
    type: ResourceType,
    name: string,
    patchType: PatchType,
    patch: unknown,
    options: PatchOptions = {},
  ): Promise<KubernetesObject> {
    return this.#object({
      method: 'PATCH',
      path: objectPath(type, options.namespace ?? '', name, options.subresource),
      query: { ...writeQuery(options), force: options.force },
      headers: { 'Content-Type': PATCH_CONTENT_TYPES[patchType] },
      body: patch,
      target: this.#target(type, name),
      signal: options.signal,
    });
  }

  /** Deletes an object. The answer is the object if finalizers or a grace period keep it for now, or a `Status`. */
  delete(type: ResourceType, name: string, options: DeleteOptions = {}): Promise<KubernetesObject> {
    const { namespace = '', propagationPolicy, gracePeriodSeconds, preconditions } = options;
    return this.#object({
      method: 'DELETE',
      path: objectPath(type, namespace, name, options.subresource),
      body: {
        kind: 'DeleteOptions',
        apiVersion: 'v1',
        propagationPolicy,
        gracePeriodSeconds,
        preconditions,
        dryRun: options.dryRun ? ['All'] : undefined,
      },
      target: this.#target(type, name),
      signal: options.signal,
    });
  }

  /** Opens the log of a container. Destroy the stream to stop reading early. */
  async logs(namespace: string, pod: string, options: LogOptions = {}): Promise<Readable> {
    const { signal, ...query } = options;
    const type = { group: '', version: 'v1', name: 'pods', namespaced: true };
    const response = await this.#exchange({
      path: objectPath(type, namespace, pod, 'log'),
      query,
      target: { group: '', resource: type.name, name: pod },
      signal,
    });
    return response.body;
  }

  /** Runs a command in a container. */
  async exec(namespace: string, pod: string, options: ExecOptions): Promise<ExecSession> {
    checkName('pod', pod);
    await this.#limiter.wait(options.signal);
    return openExec(this.#transport, this.#headers, namespace, pod, options);
  }

  #target({ group, name: resource }: ResourceType, name: string): ApiRequest['target'] {
    return this.#options.namesResources ? { group, resource, name } : undefined;
  }

  async #object(request: ApiRequest): Promise<KubernetesObject> {
    const answer = await this.requestJson(request);
    if (isObject(answer)) return answer;
    throw new ArgoError('KUBERNETES_API', 'the server did not answer with an object');
  }

  /** Sends a request to any path, with the rate limit, retries and error handling of the other methods. */
  async requestJson(request: ApiRequest): Promise<unknown> {
    const text = await this.requestText(request);
    try {
      return parseJson(text);
    } catch (error) {
      throw new ArgoError('KUBERNETES_API', `unable to decode the answer: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  /** Like {@link requestJson}, but returns the text of the answer. */
  async requestText(request: ApiRequest): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.#exchange(request);
      try {
        const body = await buffer(response.body);
        this.#options.metrics?.received(this.#host, described(request, response.statusCode), body.length);
        return body.toString('utf8');
      } catch (error) {
        if (this.#isAborted(request.signal))
          throw new ArgoError('ABORTED', 'context canceled', { cause: error });
        // Reading again is safe, and the server may only have been restarting.
        const isRead = (request.method ?? 'GET') === 'GET';
        if (!isRead || !isConnectionReset(error) || attempt > MAX_RETRIES)
          throw new ArgoError(
            'UNAVAILABLE',
            `unexpected error when reading response body. Please retry. Original error: ${errorMessage(error)}`,
            { cause: error },
          );
        await sleep(1000, request.signal);
      }
    }
  }

  #isAborted(signal: AbortSignal | undefined): boolean {
    return this.#closed.signal.aborted || signal?.aborted === true;
  }

  /** Sends a request, again if the server or a broken connection calls for it, and throws for failure answers. */
  async #exchange(request: ApiRequest, limited = true): Promise<HttpResponse> {
    const { method = 'GET', signal } = request;
    const { metrics } = this.#options;
    const limiter = request.path.startsWith(ARGO_PATH) ? this.#argoLimiter : this.#limiter;
    let previous: string | undefined;
    for (let attempt = 1; ; attempt++) {
      if (limited) {
        const started = performance.now();
        await limiter.wait(signal);
        metrics?.waited(this.#host, described(request), performance.now() - started);
      }
      let response: HttpResponse;
      try {
        response = await this.#send(request);
      } catch (error) {
        const retryable = method === 'GET' && isConnectionReset(error) && !this.#isAborted(signal);
        if (!retryable || attempt > MAX_RETRIES) throw withPrevious(error, previous);
        previous = errorMessage(error instanceof Error ? (error.cause ?? error) : error);
        metrics?.retried(this.#host, described(request));
        await sleep(1000, signal);
        continue;
      }
      const { statusCode, headers } = response;
      this.#warn(headers.warning);
      if (statusCode >= 200 && statusCode < 300) return response;
      const retryAfter = /^\d+$/.test(headers['retry-after'] ?? '')
        ? Number(headers['retry-after'])
        : undefined;
      const mayRetry = (statusCode === 429 || statusCode >= 500) && retryAfter !== undefined;
      if (!mayRetry || attempt > MAX_RETRIES) throw await failure(request, response, retryAfter ?? 0);
      response.body.destroy();
      metrics?.retried(this.#host, described(request, statusCode));
      this.#logger.debug('Got a Retry-After response', { delay: retryAfter, attempt, path: request.path });
      await sleep(retryAfter * 1000, signal);
    }
  }

  /** One request, with the extra attempts of the `retry` option. */
  async #send(request: ApiRequest): Promise<HttpResponse> {
    const body = request.body === undefined ? undefined : stringifyJson(request.body);
    const { attempts, delayMs } = this.#options.retry ?? { attempts: 0, delayMs: 0 };
    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      const started = performance.now();
      const report = (code: number): void => {
        const sent = described(request, code);
        this.#options.onRequest?.(sent);
        const bytes = Buffer.byteLength(body ?? '');
        this.#options.metrics?.sent(this.#host, sent, performance.now() - started, bytes);
      };
      try {
        const response = await this.#sendOnce(request, body);
        const { statusCode } = response;
        report(statusCode);
        const retryable = statusCode === 429 || (statusCode >= 500 && statusCode !== 501);
        if (!retryable || attempt >= attempts) return response;
        response.body.destroy();
      } catch (error) {
        failure = error;
        report(0);
      }
      if (failure !== undefined && (attempt >= attempts || this.#isAborted(request.signal))) throw failure;
      await sleep(Math.min(delayMs * 2 ** attempt, MAX_RETRY_DELAY), request.signal);
    }
  }

  async #sendOnce(request: ApiRequest, body: string | undefined): Promise<HttpResponse> {
    const { serverTimeoutSeconds } = this.#options;
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(request.query ?? {}))
      if (value !== undefined && value !== '') query.append(name, String(value));
    if (serverTimeoutSeconds !== undefined && !query.has('timeout'))
      query.set('timeout', `${serverTimeoutSeconds}s`);

    // The connection lives until the body was read, and as long either signal can end it.
    const { signal } = request;
    const closed = this.#closed.signal;
    const abort = new AbortController();
    const onAbort = (): void => abort.abort(signal?.aborted ? signal.reason : closed.reason);
    const release = (): void => {
      signal?.removeEventListener('abort', onAbort);
      closed.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort);
    closed.addEventListener('abort', onAbort);
    if (this.#isAborted(signal)) onAbort();
    try {
      const response = await this.#transport.send({
        method: request.method ?? 'GET',
        path: request.path,
        query,
        headers: {
          ...this.#headers,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...request.headers,
        },
        ...(body === undefined ? {} : { body }),
        signal: abort.signal,
      });
      response.body.once('close', release);
      return response;
    } catch (error) {
      release();
      throw error;
    }
  }

  #warn(header: string | undefined): void {
    for (const text of parseWarnings(header ?? '')) {
      if (this.#options.onWarning) this.#options.onWarning(text);
      else this.#logger.warn(text);
    }
  }
}

/** A request as the metrics see it. */
const described = ({ method = 'GET', path, query, body }: ApiRequest, statusCode = 0): SentRequest => ({
  method,
  path,
  query,
  body,
  statusCode,
});

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

function writeQuery(options: WriteOptions): Record<string, string | undefined> {
  return {
    dryRun: options.dryRun ? 'All' : undefined,
    fieldManager: options.fieldManager,
    fieldValidation: options.fieldValidation,
  };
}

/** Escapes a part of a path. Colons are common in the names of RBAC objects and need no escaping. */
const escapeSegment = (text: string): string => encodeURIComponent(text).replaceAll('%3A', ':');

function collectionPath(type: ResourceType, namespace: string): string {
  const { group, version, name } = type;
  const root = group === '' ? '/api' : `/apis/${escapeSegment(group)}`;
  const scope = namespace === '' ? '' : `/namespaces/${escapeSegment(namespace)}`;
  if (namespace !== '') checkName('namespace', namespace);
  return `${root}/${escapeSegment(version)}${scope}/${escapeSegment(name)}`;
}

function objectPath(type: ResourceType, namespace: string, name: string, subresource = ''): string {
  if (name === '') throw invalid('resource name may not be empty');
  checkName('resource', name);
  if (type.namespaced === true && namespace === '')
    throw invalid('an empty namespace may not be set when a resource name is provided');
  // A subresource can have a path of its own, such as `proxy/metrics`.
  const suffix = subresource === '' ? '' : `/${subresource.split('/').map(escapeSegment).join('/')}`;
  return `${collectionPath(type, namespace)}/${escapeSegment(name)}${suffix}`;
}

/** Names that would change the path of the request must never be sent. */
function checkName(what: 'resource' | 'namespace' | 'pod', name: string): void {
  if (name === '.' || name === '..') throw invalid(`invalid ${what} name "${name}": [may not be '${name}']`);
  const problems = ['/', '%']
    .filter((char) => name.includes(char))
    .map((char) => `may not contain '${char}'`);
  if (problems.length > 0)
    throw invalid(`invalid ${what} name ${JSON.stringify(name)}: [${problems.join(' ')}]`);
}

function impersonationHeaders(user: Impersonation): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = { 'Impersonate-User': user.userName };
  if (user.uid) headers['Impersonate-Uid'] = user.uid;
  if (user.groups?.length) headers['Impersonate-Group'] = [...user.groups];
  for (const [key, values] of Object.entries(user.extra ?? {}))
    headers[`Impersonate-Extra-${escapeHeaderKey(key)}`] = [...values];
  return headers;
}

/** Percent-encodes what may not stand in the name of a header, as client-go does. */
const escapeHeaderKey = (key: string): string =>
  [...Buffer.from(key)]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z0-9!#$&'*+\-.^_`|~]/.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    })
    .join('');

/** Reads the texts of `Warning: 299 - "text"` headers, which may be several in one line. */
function parseWarnings(header: string): string[] {
  const texts: string[] = [];
  for (const match of header.matchAll(/(?:^|,\s*)299 [^ ]+ "((?:[^"\\]|\\.)*)"/g))
    texts.push((match[1] ?? '').replace(/\\(.)/g, '$1'));
  return texts;
}

function toList(answer: unknown): KubernetesList {
  const kind = getString(answer, 'kind').replace(/List$/, '');
  const apiVersion = getString(answer, 'apiVersion');
  const items = getArray(answer, 'items').filter(isObject);
  // Built-in kinds come without their type in lists.
  for (const item of items) {
    if (item.kind === undefined && item.apiVersion === undefined) {
      item.apiVersion = apiVersion;
      item.kind = kind;
    }
  }
  const metadata = isObject(answer) && isObject(answer.metadata) ? answer.metadata : ({} as JsonObject);
  const { remainingItemCount } = metadata;
  return {
    items,
    resourceVersion: getString(metadata, 'resourceVersion'),
    continue: getString(metadata, 'continue'),
    ...(typeof remainingItemCount === 'number' ? { remainingItemCount } : {}),
  };
}

const isBrokenBody = (error: unknown): boolean =>
  isConnectionReset(error) || (error instanceof Error && 'code' in error && error.code === 'Z_BUF_ERROR');

function withPrevious(error: unknown, previous: string | undefined): unknown {
  if (previous === undefined || !(error instanceof ArgoError) || error.message.endsWith(previous))
    return error;
  return new ArgoError(error.code, `${error.message} - error from a previous attempt: ${previous}`, {
    cause: error,
  });
}

/** Longest error answer that is read. */
const MAX_ERROR_BODY = 4 * 1024 * 1024;

async function failure(request: ApiRequest, response: HttpResponse, retryAfter: number): Promise<ArgoError> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_ERROR_BODY) break;
    }
  } catch {
    // The status alone still says what happened.
  }
  return errorFromResponse(
    { method: request.method ?? 'GET', ...(request.target ?? { group: '', resource: '', name: '' }) },
    response.statusCode,
    response.headers['content-type'] ?? '',
    Buffer.concat(chunks).toString('utf8'),
    retryAfter,
  );
}
