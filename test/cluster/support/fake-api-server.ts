/**
 * A small Kubernetes API server in memory, for tests of controllers and clients.
 *
 * It speaks real HTTP on a free local port and behaves like the original in what controllers rely on: CRUD with
 * resource versions and conflicts, lists in chunks with selectors, watches with replay, bookmarks and "too old"
 * errors, JSON, merge, strategic and server-side apply patches, dry runs, status subresources, generations,
 * finalizers, garbage collection of owned objects, custom resource definitions, and both forms of discovery.
 *
 * What it does not do: validation, defaults, admission, RBAC (every access review says yes), conversion between
 * versions (only the `apiVersion` of custom resources changes), field ownership conflicts, or running anything.
 *
 * ```ts
 * const api = await FakeApiServer.start();
 * t.after(() => api.close());
 * api.put({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a', namespace: 'default' } });
 * const client = new KubeClient(api.connection);
 * ```
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { buffer } from 'node:stream/consumers';
import type { ClusterConnection } from '../../../src/cluster/config.ts';
import {
  cloneJson,
  deletePath,
  equalJson,
  getArray,
  getObject,
  getPath,
  getString,
  isObject,
  type JsonObject,
  parseJson,
  stringifyJson,
} from '../../../src/json/index.ts';
import { applyJsonPatch, applyMergePatch, type JsonPatchOperation } from '../../../src/json/patch.ts';
import { applyStrategicPatch } from '../../../src/kube/strategic-merge.ts';
import {
  type KubernetesObject,
  labelsOf,
  nameOf,
  namespaceOf,
  type ObjectMeta,
  parseApiVersion,
  toApiVersion,
} from '../../../src/kube/types.ts';
import { parseYaml } from '../../../src/yaml/index.ts';
import { withoutNulls } from '../../support/fake-applications.ts';
import { BUILT_IN_RESOURCES, type FakeResource } from './built-in-resources.ts';
import { fieldPaths, recordFields } from './managed-fields.ts';

/** A request the server got. */
export interface RecordedRequest {
  method: string;
  /** Path without the query. */
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: string;
}

/** An answer that a test gives in place of the server. */
export interface FakeAnswer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

interface StoredEvent {
  version: number;
  type: 'ADDED' | 'MODIFIED' | 'DELETED';
  resource: string;
  object: KubernetesObject;
  previous?: KubernetesObject;
}

interface Watcher {
  resource: FakeResource;
  namespace: string;
  matches: (object: KubernetesObject) => boolean;
  bookmarks: boolean;
  response: ServerResponse;
}

/** A request for a known resource. */
interface Call extends RecordedRequest {
  resource: FakeResource;
  namespace: string;
  name: string;
  subresource: string;
}

type Change = { status: number; object: KubernetesObject };

/** An error answered as a `Status` object. */
/** The object of a PUT request. The path says where it is, and the object must not say something else. */
function replacement({ body, resource, namespace, name }: Call): KubernetesObject {
  const sent = parseObject(body);
  const { namespace: own = '', name: ownName = '' } = sent.metadata ?? {};
  if (ownName !== name)
    throw new StatusError(
      400,
      'BadRequest',
      `the name of the object (${ownName}) does not match the name on the URL (${name})`,
    );
  if (!resource.namespaced) return sent;
  if (own !== '' && own !== namespace)
    throw new StatusError(
      400,
      'BadRequest',
      'the namespace of the provided object does not match the namespace sent on the request',
    );
  return { ...sent, metadata: { ...sent.metadata, namespace } };
}

class StatusError extends Error {
  readonly status: JsonObject;

  constructor(code: number, reason: string, message: string, details: JsonObject = {}) {
    super(message);
    this.status = {
      kind: 'Status',
      apiVersion: 'v1',
      metadata: {},
      status: 'Failure',
      message,
      reason,
      details,
      code,
    };
  }
}

const ALL_VERBS = ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'];
const APPLY = 'application/apply-patch+yaml';
const CRD = 'customresourcedefinitions.apiextensions.k8s.io';

/** Name of a resource with its group, such as `deployments.apps`. */
const keyOf = ({ group, name }: FakeResource): string => (group === '' ? name : `${name}.${group}`);
const apiVersionOf = ({ group, version }: FakeResource): string => toApiVersion(group, version);
const now = (): string => `${new Date().toISOString().slice(0, 19)}Z`;

/** See the top of this file. */
export class FakeApiServer implements AsyncDisposable {
  /** Requests so far, oldest first. */
  readonly requests: RecordedRequest[] = [];
  /** Answers a request in place of the server, for failures. Return `undefined` to let it through. */
  intercept: ((request: RecordedRequest) => FakeAnswer | undefined) | undefined;
  /** What `/version` says. */
  gitVersion = 'v1.37.4+fake1';
  /** What `/openapi/v2` says. */
  openApi: JsonObject = { swagger: '2.0', definitions: {} };
  /** False makes the server behave like those before aggregated discovery. */
  aggregatedDiscovery = true;
  /** Groups and versions whose extension API server is down, such as `metrics.k8s.io/v1beta1`. */
  readonly staleVersions = new Set<string>();
  /** False allows objects in namespaces that do not exist. */
  requireNamespaces = true;

  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #resources: FakeResource[];
  /** Objects by resource and `namespace/name`. */
  readonly #objects = new Map<string, Map<string, KubernetesObject>>();
  readonly #watchers = new Set<Watcher>();
  #events: StoredEvent[] = [];
  #version = 100;
  #compacted = 0;

  private constructor(resources: readonly FakeResource[]) {
    this.#resources = [...resources];
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch((error: unknown) => {
        const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
        const { status } = error instanceof StatusError ? error : new StatusError(500, 'InternalError', text);
        if (response.headersSent) response.destroy();
        else send(response, Number(status.code), status);
      });
    });
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
  }

  /** Starts a server with the common built-in kinds and the namespaces `default` and `kube-system`. */
  static async start(resources: readonly FakeResource[] = BUILT_IN_RESOURCES): Promise<FakeApiServer> {
    const server = new FakeApiServer(resources);
    server.#server.listen(0, '127.0.0.1');
    await once(server.#server, 'listening');
    for (const name of ['default', 'kube-system'])
      server.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
    return server;
  }

  /** How to connect to this server. */
  get connection(): ClusterConnection {
    const { port } = this.#server.address() as AddressInfo;
    return { server: `http://127.0.0.1:${port}`, config: { tlsClientConfig: { insecure: false } } };
  }

  /** Resource version of the last change. */
  get resourceVersion(): string {
    return String(this.#version);
  }

  /** Stops the server and closes all connections. */
  async close(): Promise<void> {
    const closed = once(this.#server, 'close');
    this.#server.close();
    this.dropConnections();
    await closed;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** Breaks all connections, as when the server crashes. It keeps accepting new ones. */
  dropConnections(): void {
    for (const socket of this.#sockets) socket.destroy();
  }

  /** Forgets old changes, so that watches from old resource versions fail with status 410. */
  compact(): void {
    this.#compacted = this.#version;
    this.#events = [];
  }

  /** Tells the watches that asked for bookmarks how far they are. */
  sendBookmarks(): void {
    const metadata = { resourceVersion: this.resourceVersion };
    for (const { resource, response, bookmarks } of this.#watchers) {
      const object = { apiVersion: apiVersionOf(resource), kind: resource.kind, metadata };
      if (bookmarks) response.write(`${stringifyJson({ type: 'BOOKMARK', object })}\n`);
    }
  }

  /** Number of open watches: all, or those of one resource such as `deployments.apps`. */
  watchCount(resource?: string): number {
    const watchers = [...this.#watchers];
    return watchers.filter((watcher) => resource === undefined || keyOf(watcher.resource) === resource)
      .length;
  }

  /** Creates or replaces an object as it is, including its status. Returns what was stored. */
  put(object: KubernetesObject): KubernetesObject {
    const resource = this.#resourceOf(object);
    return this.#store(resource, cloneJson(object), this.#table(resource).get(keyIn(resource, object)));
  }

  /** A stored object, or `undefined`. */
  get(apiVersion: string, kind: string, namespace: string, name: string): KubernetesObject | undefined {
    const resource = this.#resourceOf({ apiVersion, kind });
    return this.#table(resource).get(`${resource.namespaced ? namespace : ''}/${name}`);
  }

  /** All stored objects of a kind. */
  list(apiVersion: string, kind: string): KubernetesObject[] {
    return [...this.#table(this.#resourceOf({ apiVersion, kind })).values()];
  }

  /** Deletes an object at once, whatever its finalizers. */
  remove(apiVersion: string, kind: string, namespace: string, name: string): void {
    const object = this.get(apiVersion, kind, namespace, name);
    if (object) this.#erase(this.#resourceOf({ apiVersion, kind }), object);
  }

  #resourceOf(object: KubernetesObject): FakeResource {
    const { group, version } = parseApiVersion(object.apiVersion ?? '');
    const resource = this.#find(group, version, (item) => item.kind === object.kind);
    if (!resource) throw new Error(`the fake server has no ${object.apiVersion} ${object.kind}`);
    return resource;
  }

  #find(group: string, version: string, test: (resource: FakeResource) => boolean): FakeResource | undefined {
    return this.#resources.find((item) => item.group === group && item.version === version && test(item));
  }

  #table(resource: FakeResource): Map<string, KubernetesObject> {
    const key = keyOf(resource);
    const table = this.#objects.get(key) ?? new Map<string, KubernetesObject>();
    this.#objects.set(key, table);
    return table;
  }

  // ---- storage ----

  #store(
    resource: FakeResource,
    object: KubernetesObject,
    existing: KubernetesObject | undefined,
  ): KubernetesObject {
    const metadata: ObjectMeta = { ...object.metadata };
    metadata.uid ??= existing?.metadata?.uid ?? randomUUID();
    metadata.creationTimestamp ??= existing?.metadata?.creationTimestamp ?? now();
    if (!resource.namespaced) delete metadata.namespace;
    if (resource.hasStatus) {
      const previous = existing?.metadata?.generation ?? 0;
      const changed = !existing || !equalJson(desiredState(existing), desiredState(object));
      metadata.generation = previous + (changed ? 1 : 0);
    }
    this.#version += 1;
    metadata.resourceVersion = String(this.#version);
    const stored: KubernetesObject = { ...object, metadata };
    if (keyOf(resource) === CRD) stored.status = establishedStatus(stored);
    this.#table(resource).set(keyIn(resource, stored), stored);
    this.#publish(resource, existing ? 'MODIFIED' : 'ADDED', stored, existing);
    if (keyOf(resource) === CRD) this.#defineResources(stored);
    return stored;
  }

  /** Removes an object, what it owns, and for a namespace what is in it. */
  #erase(resource: FakeResource, object: KubernetesObject): void {
    if (!this.#table(resource).delete(keyIn(resource, object))) return;
    this.#version += 1;
    const last = { ...object, metadata: { ...object.metadata, resourceVersion: this.resourceVersion } };
    this.#publish(resource, 'DELETED', last, object);
    if (keyOf(resource) === CRD) this.#removeDefinition(object);
    const uid = object.metadata?.uid;
    const isNamespace = keyOf(resource) === 'namespaces';
    this.#forEachObject((other, item) => {
      const owned = item.metadata?.ownerReferences?.some((owner) => owner.uid === uid);
      const contained = isNamespace && other.namespaced && namespaceOf(item) === nameOf(object);
      if (owned || contained) this.#erase(other, item);
    });
  }

  #forEachObject(visit: (resource: FakeResource, object: KubernetesObject) => void): void {
    for (const resource of [...this.#resources])
      for (const object of [...this.#table(resource).values()]) visit(resource, object);
  }

  #publish(
    resource: FakeResource,
    type: StoredEvent['type'],
    object: KubernetesObject,
    previous: KubernetesObject | undefined,
  ): void {
    const event = {
      version: this.#version,
      type,
      resource: keyOf(resource),
      object,
      ...(previous && { previous }),
    };
    this.#events.push(event);
    for (const watcher of this.#watchers) deliver(watcher, event);
  }

  #defineResources(definition: KubernetesObject): void {
    const names = getObject(definition, 'spec', 'names');
    this.#dropResources(nameOf(definition));
    for (const version of getArray(definition, 'spec', 'versions')) {
      if (getPath(version, 'served') !== true) continue;
      this.#resources.push({
        group: getString(definition, 'spec', 'group'),
        version: getString(version, 'name'),
        name: getString(names, 'plural'),
        kind: getString(names, 'kind'),
        namespaced: getString(definition, 'spec', 'scope') !== 'Cluster',
        hasStatus: getObject(version, 'subresources', 'status') !== undefined,
      });
    }
  }

  #dropResources(key: string): void {
    this.#resources.splice(0, Infinity, ...this.#resources.filter((resource) => keyOf(resource) !== key));
  }

  #removeDefinition(definition: KubernetesObject): void {
    const key = nameOf(definition);
    this.#forEachObject((resource, object) => {
      if (keyOf(resource) === key) this.#erase(resource, object);
    });
    this.#dropResources(key);
    for (const watcher of this.#watchers) if (keyOf(watcher.resource) === key) watcher.response.end();
  }

  // ---- requests ----

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const recorded: RecordedRequest = {
      method: request.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
      body: (await buffer(request)).toString('utf8'),
    };
    this.requests.push(recorded);
    const answer = this.intercept?.(recorded) ?? this.#discover(recorded);
    if (answer) {
      send(response, answer.status, answer.body, answer.headers);
      return;
    }
    const call = this.#parse(recorded);
    if (call.name === '' && call.method === 'GET') {
      if (/^(true|1)$/.test(call.query.get('watch') ?? '')) this.#watch(call, response);
      else send(response, 200, this.#list(call));
      return;
    }
    const { status, object } = this.#change(call);
    send(response, status, asVersion(object, call.resource));
  }

  #parse(request: RecordedRequest): Call {
    const [, group = '', version = '', namespace = '', plural = '', name = '', subresource = ''] = (
      /^\/(?:api|apis\/([^/]+))\/([^/]+)(?:\/namespaces\/([^/]+)(?=\/))?\/([^/]+)(?:\/([^/]+)(?:\/(.+))?)?$/.exec(
        request.path,
      ) ?? []
    ).map((part) => decodeURIComponent(part ?? ''));
    // The namespaces themselves have the same form as what is in them.
    const isStatusOfNamespace = plural === 'status' && name === '' && namespace !== '';
    const resource = this.#find(group, version, (item) =>
      isStatusOfNamespace ? item.name === 'namespaces' : item.name === plural,
    );
    if (!resource) throw new StatusError(404, 'NotFound', 'the server could not find the requested resource');
    if (this.staleVersions.has(apiVersionOf(resource)))
      throw new StatusError(
        503,
        'ServiceUnavailable',
        'the server is currently unable to handle the request',
      );
    if (isStatusOfNamespace)
      return { ...request, resource, namespace: '', name: namespace, subresource: 'status' };
    return { ...request, resource, namespace, name, subresource };
  }

  #discover({ method, path, headers, body }: RecordedRequest): FakeAnswer | undefined {
    if (method === 'POST' && /\/selfsubject(access|rules)reviews$/.test(path))
      return { status: 201, body: { ...parseObject(body), status: { allowed: true } } };
    if (path === '/openapi/v2') return { status: 200, body: this.openApi };
    if (path === '/version') {
      const [, major, minor] = /v(\d+)\.(\d+)/.exec(this.gitVersion) ?? [];
      return { status: 200, body: { major, minor, gitVersion: this.gitVersion, platform: 'linux/amd64' } };
    }
    const [, group = '', version] = /^\/(?:api|apis\/([^/]+))\/([^/]+)$/.exec(path) ?? [];
    if (version !== undefined) {
      const resources = this.#resources.filter((item) => item.group === group && item.version === version);
      const groupVersion = toApiVersion(group, version);
      if (resources.length === 0 || this.staleVersions.has(groupVersion)) return undefined;
      return {
        status: 200,
        body: { kind: 'APIResourceList', groupVersion, resources: resources.flatMap(legacyResource) },
      };
    }
    if (path !== '/api' && path !== '/apis') return undefined;
    const versions = this.#resources
      .filter((item) => (item.group === '') === (path === '/api'))
      .map((item) => [item.group, item.version] as const);
    const groups = [...new Set(versions.map(([name]) => name))].map((name) => ({
      name,
      versions: [...new Set(versions.filter(([other]) => other === name).map(([, item]) => item))],
    }));
    const aggregated = this.aggregatedDiscovery && headers.accept?.includes('as=APIGroupDiscoveryList');
    return { status: 200, body: aggregated ? this.#aggregated(groups) : legacyGroups(path, groups) };
  }

  #aggregated(groups: readonly { name: string; versions: string[] }[]): JsonObject {
    const versionOf = (group: string, version: string): JsonObject => {
      if (this.staleVersions.has(toApiVersion(group, version))) return { version, freshness: 'Stale' };
      const resources = this.#resources
        .filter((item) => item.group === group && item.version === version)
        .map(({ name, kind, namespaced, verbs = ALL_VERBS }) => ({
          resource: name,
          responseKind: { group, version, kind },
          scope: namespaced ? 'Namespaced' : 'Cluster',
          verbs,
        }));
      return { version, freshness: 'Current', resources };
    };
    const items = groups.map(({ name, versions }) => ({
      metadata: { name },
      versions: versions.map((version) => versionOf(name, version)),
    }));
    return { kind: 'APIGroupDiscoveryList', apiVersion: 'apidiscovery.k8s.io/v2', items };
  }

  #list({ resource, namespace, query }: Call): JsonObject {
    const matches = selectorOf(query);
    const compare = (a: KubernetesObject, b: KubernetesObject): number =>
      keyIn(resource, a) < keyIn(resource, b) ? -1 : 1;
    let items = [...this.#table(resource).values()]
      .filter((item) => (namespace === '' || namespaceOf(item) === namespace) && matches(item))
      .sort(compare);
    const metadata: JsonObject = { resourceVersion: this.resourceVersion };
    const token = query.get('continue');
    if (token) {
      const [version, after] = JSON.parse(Buffer.from(token, 'base64').toString()) as [number, string];
      if (version < this.#compacted)
        throw new StatusError(
          410,
          'Expired',
          'The provided continue parameter is too old to display a consistent list result.',
        );
      metadata.resourceVersion = String(version);
      items = items.filter((item) => keyIn(resource, item) > after);
    }
    const limit = Number(query.get('limit') ?? 0);
    const last = items[limit - 1];
    if (limit > 0 && last && items.length > limit) {
      const next = [Number(metadata.resourceVersion), keyIn(resource, last)];
      metadata.continue = Buffer.from(JSON.stringify(next)).toString('base64');
      metadata.remainingItemCount = items.length - limit;
      items = items.slice(0, limit);
    }
    // Like the original, leave out the type of the items of built-in kinds.
    const isCustom = this.get('apiextensions.k8s.io/v1', 'CustomResourceDefinition', '', keyOf(resource));
    const shown = items.map((item) => {
      const { apiVersion: _apiVersion, kind: _kind, ...rest } = item;
      return isCustom ? asVersion(item, resource) : rest;
    });
    return { kind: `${resource.kind}List`, apiVersion: apiVersionOf(resource), metadata, items: shown };
  }

  #watch({ resource, namespace, query }: Call, response: ServerResponse): void {
    const from = query.get('resourceVersion') ?? '';
    const matches = selectorOf(query);
    const bookmarks = query.get('allowWatchBookmarks') === 'true';
    const watcher: Watcher = { resource, namespace, matches, bookmarks, response };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.flushHeaders();
    if (from !== '' && from !== '0' && Number(from) < this.#compacted) {
      const message = `too old resource version: ${from} (${this.#compacted})`;
      const { status } = new StatusError(410, 'Expired', message);
      response.end(`${stringifyJson({ type: 'ERROR', object: status })}\n`);
      return;
    }
    if (from === '' || from === '0') {
      for (const object of this.#table(resource).values())
        deliver(watcher, { version: 0, type: 'ADDED', resource: keyOf(resource), object });
    } else {
      for (const event of this.#events) if (event.version > Number(from)) deliver(watcher, event);
    }
    this.#watchers.add(watcher);
    const seconds = Number(query.get('timeoutSeconds') ?? 0);
    const timer = seconds > 0 ? setTimeout(() => response.end(), seconds * 1000) : undefined;
    response.once('close', () => {
      clearTimeout(timer);
      this.#watchers.delete(watcher);
    });
  }

  #change(call: Call): Change {
    const { method, resource, namespace, name, subresource } = call;
    if (method === 'POST') return this.#create(call);
    const existing = this.#table(resource).get(`${resource.namespaced ? namespace : ''}/${name}`);
    const isApply = call.headers['content-type'] === APPLY;
    if (!existing && !(isApply && subresource === '')) throw notFound(keyOf(resource), name);
    if (method === 'GET') return { status: 200, object: existing ?? {} };
    if (method === 'DELETE') return this.#delete(call, existing ?? {});

    const metadata: ObjectMeta = resource.namespaced ? { name, namespace } : { name };
    const base = existing ?? { apiVersion: apiVersionOf(resource), kind: resource.kind, metadata };
    const sent = method === 'PUT' ? replacement(call) : patched(call, asVersion(base, resource));
    const object = recordChange(call, existing, normalized(existing ? merged(call, existing, sent) : sent));
    if (existing && equalJson(withoutTimes(existing), withoutTimes(object)))
      return { status: 200, object: existing };
    if (!existing) this.#checkNamespace(resource, namespace);
    const status = existing ? 200 : 201;
    if (call.query.get('dryRun') === 'All') return { status, object };
    const stored = this.#store(resource, object, existing);
    if (stored.metadata?.deletionTimestamp && !stored.metadata.finalizers?.length)
      this.#erase(resource, stored);
    return { status, object: stored };
  }

  #create(call: Call): Change {
    const { resource, namespace } = call;
    const sent = parseObject(call.body);
    const { generateName = '' } = sent.metadata ?? {};
    const name = nameOf(sent) || (generateName && `${generateName}${randomUUID().slice(0, 5)}`);
    if (name === '') {
      const problem = 'metadata.name: Required value: name or generateName is required';
      throw new StatusError(422, 'Invalid', `${resource.kind} "" is invalid: ${problem}`);
    }
    this.#checkNamespace(resource, namespace);
    const metadata = { ...sent.metadata, name, ...(resource.namespaced ? { namespace } : {}) };
    const object = normalized({ ...sent, metadata });
    if (resource.hasStatus) delete object.status;
    if (this.#table(resource).has(keyIn(resource, object))) {
      const details = { name, group: resource.group, kind: resource.name };
      throw new StatusError(409, 'AlreadyExists', `${keyOf(resource)} "${name}" already exists`, details);
    }
    const recorded = recordChange(call, undefined, object);
    const dryRun = call.query.get('dryRun') === 'All';
    return { status: 201, object: dryRun ? recorded : this.#store(resource, recorded, undefined) };
  }

  #checkNamespace(resource: FakeResource, namespace: string): void {
    if (!resource.namespaced || !this.requireNamespaces) return;
    if (!this.get('v1', 'Namespace', '', namespace)) throw notFound('namespaces', namespace);
  }

  #delete({ resource, body, query }: Call, object: KubernetesObject): Change {
    const options = body === '' ? {} : parseObject(body);
    const wanted = getObject(options, 'preconditions') ?? {};
    for (const [field, label] of [
      ['uid', 'UID'],
      ['resourceVersion', 'ResourceVersion'],
    ] as const) {
      const actual = object.metadata?.[field];
      if (wanted[field] === undefined || wanted[field] === actual) continue;
      const problem = `Precondition failed: ${label} in precondition: ${String(wanted[field])}, ${label} in object meta: ${actual}`;
      throw conflict(resource, nameOf(object), problem);
    }
    const done = { kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Success' };
    if (query.get('dryRun') === 'All' || getArray(options, 'dryRun').includes('All'))
      return { status: 200, object: done };
    if (options.propagationPolicy === 'Orphan') this.#orphan(object);
    if (!object.metadata?.finalizers?.length) {
      this.#erase(resource, object);
      return { status: 200, object: done };
    }
    if (object.metadata.deletionTimestamp) return { status: 200, object };
    const metadata = { ...object.metadata, deletionTimestamp: now(), deletionGracePeriodSeconds: 0 };
    return { status: 200, object: this.#store(resource, { ...object, metadata }, object) };
  }

  #orphan(owner: KubernetesObject): void {
    this.#forEachObject((resource, item) => {
      const owners = item.metadata?.ownerReferences ?? [];
      const ownerReferences = owners.filter((reference) => reference.uid !== owner.metadata?.uid);
      if (ownerReferences.length < owners.length)
        this.#store(resource, { ...item, metadata: { ...item.metadata, ownerReferences } }, item);
    });
  }
}

const keyIn = (resource: FakeResource, object: KubernetesObject): string =>
  `${resource.namespaced ? namespaceOf(object) : ''}/${nameOf(object)}`;

/** Objects are stored once and shown in the version of the request. */
const asVersion = (object: KubernetesObject, resource: FakeResource): KubernetesObject =>
  object.kind === 'Status' ? object : { ...object, apiVersion: apiVersionOf(resource) };

function send(
  response: ServerResponse,
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
): void {
  const isText = typeof body === 'string';
  response.writeHead(status, { 'Content-Type': isText ? 'text/plain' : 'application/json', ...headers });
  response.end(isText ? body : stringifyJson(body));
}

function parseObject(text: string): KubernetesObject {
  const value = parseJson(text);
  if (!isObject(value)) throw new StatusError(400, 'BadRequest', 'the body of the request is not an object');
  return value;
}

const notFound = (resource: string, name: string): StatusError =>
  new StatusError(404, 'NotFound', `${resource} "${name}" not found`, { name, kind: resource.split('.')[0] });

const conflict = (resource: FakeResource, name: string, problem: string): StatusError =>
  new StatusError(
    409,
    'Conflict',
    `Operation cannot be fulfilled on ${keyOf(resource)} "${name}": ${problem}`,
    {
      name,
      group: resource.group,
      kind: resource.name,
    },
  );

function legacyResource({
  name,
  kind,
  namespaced,
  hasStatus,
  verbs = ALL_VERBS,
}: FakeResource): JsonObject[] {
  const status = { name: `${name}/status`, kind, namespaced, verbs: ['get', 'patch', 'update'] };
  return [{ name, kind, namespaced, verbs }, ...(hasStatus ? [status] : [])];
}

function legacyGroups(path: string, groups: readonly { name: string; versions: string[] }[]): JsonObject {
  if (path === '/api') return { kind: 'APIVersions', versions: ['v1'] };
  const list = groups.map(({ name, versions }) => {
    const entries = versions.map((version) => ({ groupVersion: `${name}/${version}`, version }));
    return { name, versions: entries, preferredVersion: entries[0] };
  });
  return { kind: 'APIGroupList', groups: list };
}

/** Sends an event to a watch. An object that no longer matches the selector looks deleted to the watch. */
function deliver(watcher: Watcher, event: StoredEvent): void {
  if (event.resource !== keyOf(watcher.resource)) return;
  if (watcher.namespace !== '' && namespaceOf(event.object) !== watcher.namespace) return;
  const matched = event.previous !== undefined && watcher.matches(event.previous);
  const matches = event.type !== 'DELETED' && watcher.matches(event.object);
  if (!matched && !matches) return;
  const type = !matches ? 'DELETED' : matched ? 'MODIFIED' : 'ADDED';
  watcher.response.write(`${stringifyJson({ type, object: asVersion(event.object, watcher.resource) })}\n`);
}

/** Label selectors with `=`, `!=`, `in`, `notin`, `key` and `!key`, and field selectors with `=` and `!=`. */
function selectorOf(query: URLSearchParams): (object: KubernetesObject) => boolean {
  const checks: ((object: KubernetesObject) => boolean)[] = [];
  for (const term of (query.get('labelSelector') ?? '').split(/,(?![^(]*\))/).filter(Boolean)) {
    const [, not, key = '', operator = '', value = ''] =
      /^\s*(!?)([^\s!=]+)\s*(==?|!=|in|notin|)\s*(.*)$/.exec(term) ?? [];
    const values = value.replace(/[()\s]/g, '').split(',');
    checks.push((object) => {
      const label = labelsOf(object)[key];
      if (operator === '') return (label !== undefined) === (not === '');
      const found = label !== undefined && values.includes(label);
      return operator === '!=' || operator === 'notin' ? !found : found;
    });
  }
  for (const term of (query.get('fieldSelector') ?? '').split(',').filter(Boolean)) {
    const [, path = '', operator, value = ''] = /^([^!=]+)(==?|!=)(.*)$/.exec(term) ?? [];
    checks.push((object) => (getString(object, ...path.split('.')) === value) === (operator !== '!='));
  }
  return (object) => checks.every((check) => check(object));
}

/** The part of an object whose changes count for its generation. */
const desiredState = ({ metadata: _metadata, status: _status, ...rest }: KubernetesObject): JsonObject =>
  rest;

const withoutTimes = ({ metadata, ...rest }: KubernetesObject): JsonObject => ({
  ...rest,
  metadata: {
    ...metadata,
    managedFields: metadata?.managedFields?.map(({ time: _time, ...entry }) => entry),
  },
});

/** Combines a change with what the client cannot change: identity, and the status or everything but the status. */
function merged(
  { resource, subresource, name }: Call,
  existing: KubernetesObject,
  sent: KubernetesObject,
): KubernetesObject {
  const {
    resourceVersion,
    uid,
    creationTimestamp,
    generation,
    deletionTimestamp,
    deletionGracePeriodSeconds,
  } = existing.metadata ?? {};
  const wanted = sent.metadata?.resourceVersion ?? '';
  if (wanted !== '' && wanted !== resourceVersion)
    throw conflict(
      resource,
      name,
      'the object has been modified; please apply your changes to the latest version and try again',
    );
  if (subresource === 'status') return { ...existing, status: sent.status };
  const fixed = {
    resourceVersion,
    uid,
    creationTimestamp,
    generation,
    deletionTimestamp,
    deletionGracePeriodSeconds,
  };
  const metadata: JsonObject = { ...sent.metadata, ...fixed };
  for (const key of Object.keys(metadata)) if (metadata[key] === undefined) delete metadata[key];
  if (!resource.hasStatus) return { ...sent, metadata };
  const { status: _status, ...rest } = sent;
  return { ...rest, metadata, ...(existing.status === undefined ? {} : { status: existing.status }) };
}

/** Moves the `stringData` of a secret to its `data`. */
function normalized(object: KubernetesObject): KubernetesObject {
  // The schemas of Argo CD's own kinds allow no null, so the API server leaves them out.
  if (object.apiVersion?.startsWith('argoproj.io/')) return withoutNulls(object) as KubernetesObject;
  const { stringData, ...rest } = object;
  if (object.kind !== 'Secret' || !isObject(stringData)) return object;
  const data: JsonObject = { ...getObject(object, 'data') };
  for (const [key, value] of Object.entries(stringData))
    data[key] = Buffer.from(String(value)).toString('base64');
  return { ...rest, data };
}

function patched(call: Call, base: KubernetesObject): KubernetesObject {
  const type = call.headers['content-type'] ?? '';
  if (type === 'application/json-patch+json')
    return applyJsonPatch(base, parseJson(call.body) as JsonPatchOperation[]) as KubernetesObject;
  const patch = type === APPLY ? parseYaml(call.body) : parseJson(call.body);
  if (!isObject(patch)) throw new StatusError(400, 'BadRequest', 'the patch is not an object');
  if (type === 'application/merge-patch+json') return applyMergePatch(base, patch) as KubernetesObject;
  if (type === 'application/strategic-merge-patch+json') return applyStrategicPatch(base, patch);
  if (type === APPLY) return applied(call, base, patch);
  throw new StatusError(415, 'UnsupportedMediaType', 'the body of the request was in an unknown format');
}

/** Server-side apply: sets the fields of the patch and removes those this manager had set before and now left out. */
function applied(call: Call, base: KubernetesObject, patch: JsonObject): KubernetesObject {
  const manager = call.query.get('fieldManager') ?? '';
  if (manager === '') {
    const problem = 'fieldManager: Required value: is required for apply patch';
    throw new StatusError(422, 'Invalid', `PatchOptions.meta.k8s.io "" is invalid: ${problem}`);
  }
  const result = cloneJson(base);
  const entries = base.metadata?.managedFields ?? [];
  const mine = entries.find((entry) => entry.manager === manager && entry.operation === 'Apply');
  for (const path of fieldPaths(mine?.fieldsV1 ?? {})) {
    const names = path.map((name) => name.slice(2));
    const isShared = entries.some(
      (entry) => entry !== mine && getPath(entry.fieldsV1, ...path) !== undefined,
    );
    if (!isShared && getPath(patch, ...names) === undefined) deletePath(result, ...names);
  }
  return applyStrategicPatch(result, patch);
}

function recordChange(
  call: Call,
  existing: KubernetesObject | undefined,
  object: KubernetesObject,
): KubernetesObject {
  const isApply = call.headers['content-type'] === APPLY;
  const applied = isApply ? parseYaml(call.body) : undefined;
  const [userAgent = 'unknown'] = (call.headers['user-agent'] ?? 'unknown').split('/');
  return recordFields(
    {
      manager: call.query.get('fieldManager') || userAgent,
      operation: isApply ? 'Apply' : 'Update',
      apiVersion: apiVersionOf(call.resource),
      subresource: call.subresource,
      ...(isObject(applied) ? { applied } : {}),
    },
    existing,
    object,
  );
}

/** A new definition can be used at once, other than in the original, which needs some milliseconds. */
function establishedStatus(definition: KubernetesObject): JsonObject {
  const conditions = ['NamesAccepted', 'Established'].map((type) => ({ type, status: 'True' }));
  const acceptedNames = getObject(definition, 'spec', 'names');
  return { ...getObject(definition, 'status'), acceptedNames, conditions };
}
