/** An API server in memory, with the rules that matter for controllers: versions, finalizers and watches. */
import { randomUUID } from 'node:crypto';
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import type {
  DeleteOptions,
  GetOptions,
  KubernetesList,
  ListOptions,
  PatchOptions,
  PatchType,
  ResourceType,
  WriteOptions,
} from '../../src/cluster/client.ts';
import type { WatchEvent } from '../../src/cluster/watch.ts';
import { cloneJson, equalJson, getArray, getString, isObject, setOwn } from '../../src/json/index.ts';
import { applyMergePatch } from '../../src/json/patch.ts';
import { parseSelector } from '../../src/kube/selector.ts';
import { type KubernetesObject, labelsOf, nameOf, namespaceOf } from '../../src/kube/types.ts';

const RESOURCES: Record<string, string> = {
  Application: 'applications',
  ApplicationSet: 'applicationsets',
  AppProject: 'appprojects',
  Secret: 'secrets',
  ConfigMap: 'configmaps',
  Event: 'events',
  Lease: 'leases',
  Duck: 'ducks',
};

/** Only these have a status that normal writes do not change. */
const WITH_STATUS = new Set(['applicationsets']);

const resourceOf = ({ kind = '' }: KubernetesObject): string => getString(RESOURCES, kind) || kind;

export class FakeKubernetes {
  readonly #objects = new Map<string, KubernetesObject>();
  readonly #watchers = new Set<{ resource: string; namespace: string; push: (event: WatchEvent) => void }>();
  #version = 0;
  /** The writes so far, such as `patch applications argocd/guestbook`. */
  readonly writes: string[] = [];
  /** Can throw to let a request fail. */
  onRequest: (verb: string, resource: string, name: string) => void = () => {};

  constructor(objects: readonly KubernetesObject[] = []) {
    for (const object of objects) this.put(object);
  }

  /** Stores an object without any checks. */
  put(object: KubernetesObject): KubernetesObject {
    const id = `${resourceOf(object)}/${namespaceOf(object)}/${nameOf(object)}`;
    const before = this.#objects.get(id);
    const { stringData, ...rest } = cloneJson(object);
    if (isObject(stringData)) {
      const data = isObject(rest['data']) ? rest['data'] : {};
      for (const [key, value] of Object.entries(stringData))
        setOwn(data, key, Buffer.from(String(value)).toString('base64'));
      rest['data'] = data;
    }
    const uid = object.metadata?.uid ?? before?.metadata?.uid ?? randomUUID();
    const stored = this.#stamp({ ...rest, metadata: { ...rest.metadata, uid } });
    this.#objects.set(id, stored);
    this.#emit(before ? 'MODIFIED' : 'ADDED', id, stored);
    return stored;
  }

  /** Removes an object, whatever its finalizers are. */
  drop(id: string): void {
    const object = this.#objects.get(id);
    if (!object) throw new Error(`no ${id}`);
    this.#objects.delete(id);
    this.#emit('DELETED', id, this.#stamp(object));
  }

  /** All objects of a resource by namespace and name. */
  all(resource: string): KubernetesObject[] {
    return [...this.#objects]
      .filter(([id]) => id.startsWith(`${resource}/`))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, object]) => cloneJson(object));
  }

  #stamp(object: KubernetesObject): KubernetesObject {
    this.#version++;
    return { ...object, metadata: { ...object.metadata, resourceVersion: String(this.#version) } };
  }

  #emit(type: WatchEvent['type'], id: string, object: KubernetesObject): void {
    const resource = id.slice(0, id.indexOf('/'));
    for (const watcher of this.#watchers)
      if (watcher.resource === resource && ['', namespaceOf(object)].includes(watcher.namespace))
        watcher.push({ type, object: cloneJson(object) });
  }

  #find(verb: string, type: ResourceType, namespace: string, name: string): [string, KubernetesObject] {
    this.onRequest(verb, type.name, name);
    const id = `${type.name}/${namespace}/${name}`;
    const object = this.#objects.get(id);
    if (object) return [id, object];
    const resource = type.group === '' ? type.name : `${type.name}.${type.group}`;
    throw new KubernetesApiError(`${resource} "${name}" not found`, 404, 'NotFound');
  }

  async get(
    type: ResourceType,
    name: string,
    { namespace = '' }: GetOptions = {},
  ): Promise<KubernetesObject> {
    return cloneJson(this.#find('get', type, namespace, name)[1]);
  }

  async list(type: ResourceType, options: ListOptions = {}): Promise<KubernetesList> {
    this.onRequest('list', type.name, '');
    const { namespace = '', labelSelector = '', fieldSelector = '' } = options;
    const selector = parseSelector(labelSelector);
    const name = /^metadata\.name=(.*)$/.exec(fieldSelector)?.[1];
    const items = this.all(type.name).filter(
      (object) =>
        ['', namespaceOf(object)].includes(namespace) &&
        selector.matches(labelsOf(object)) &&
        (name === undefined || name === nameOf(object)),
    );
    return { items, resourceVersion: String(this.#version), continue: '' };
  }

  async *listAll(
    type: ResourceType,
    options: ListOptions = {},
  ): AsyncGenerator<KubernetesList, void, undefined> {
    yield await this.list(type, options);
  }

  async *watchForever(
    type: ResourceType,
    { namespace = '', signal }: ListOptions & { resourceVersion: string },
  ): AsyncGenerator<WatchEvent, void, undefined> {
    const events: WatchEvent[] = [];
    let wake = (): void => {};
    const watcher = {
      resource: type.name,
      namespace,
      push: (event: WatchEvent): void => {
        events.push(event);
        wake();
      },
    };
    this.#watchers.add(watcher);
    const onAbort = (): void => wake();
    signal?.addEventListener('abort', onAbort);
    try {
      while (!signal?.aborted) {
        const event = events.shift();
        if (event) yield event;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
      signal.throwIfAborted();
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.#watchers.delete(watcher);
    }
  }

  async create(
    type: ResourceType,
    object: KubernetesObject,
    { dryRun = false }: WriteOptions = {},
  ): Promise<KubernetesObject> {
    const name = nameOf(object);
    this.onRequest('create', type.name, name);
    const id = `${type.name}/${namespaceOf(object)}/${name}`;
    if (this.#objects.has(id))
      throw new KubernetesApiError(
        `${type.name}.${type.group} "${name}" already exists`,
        409,
        'AlreadyExists',
      );
    if (dryRun) return cloneJson(object);
    if (type.name !== 'events') this.writes.push(`create ${id}`);
    const { status: _, ...rest } = object;
    return cloneJson(this.put(WITH_STATUS.has(type.name) ? rest : object));
  }

  async update(
    type: ResourceType,
    object: KubernetesObject,
    { subresource = '', dryRun = false }: WriteOptions = {},
  ): Promise<KubernetesObject> {
    const [id, current] = this.#find('update', type, namespaceOf(object), nameOf(object));
    return this.#write('update', id, current, object, subresource, dryRun);
  }

  async patch(
    type: ResourceType,
    name: string,
    patchType: PatchType,
    patch: unknown,
    { namespace = '', subresource = '', dryRun = false }: PatchOptions = {},
  ): Promise<KubernetesObject> {
    const [id, current] = this.#find('patch', type, namespace, name);
    if (patchType !== 'merge' || !isObject(patch)) throw new Error(`no support for ${patchType} patches`);
    const wanted = applyMergePatch(current, patch) as KubernetesObject;
    return this.#write('patch', id, current, wanted, subresource, dryRun);
  }

  #write(
    verb: string,
    id: string,
    current: KubernetesObject,
    wanted: KubernetesObject,
    subresource: string,
    dryRun: boolean,
  ): KubernetesObject {
    const { resourceVersion } = wanted.metadata ?? {};
    if (resourceVersion && resourceVersion !== current.metadata?.resourceVersion)
      throw new KubernetesApiError(
        `Operation cannot be fulfilled on ${id}: the object has been modified; please apply your changes to the latest version and try again`,
        409,
        'Conflict',
      );
    const { uid, deletionTimestamp, resourceVersion: version } = current.metadata ?? {};
    const resource = id.slice(0, id.indexOf('/'));
    let next: KubernetesObject;
    if (subresource === 'status') next = { ...current, status: wanted['status'] };
    else next = WITH_STATUS.has(resource) ? { ...wanted, status: current['status'] } : wanted;
    if (next['status'] === undefined) delete next['status'];
    next = {
      ...next,
      metadata: {
        ...next.metadata,
        ...(uid && { uid }),
        ...(deletionTimestamp && { deletionTimestamp }),
        ...(version && { resourceVersion: version }),
      },
    };
    if (dryRun) return cloneJson(next);
    this.writes.push(`${verb} ${id}${subresource && ` ${subresource}`}`);
    if (equalJson(next, current)) return cloneJson(current);
    if (deletionTimestamp && getArray(next, 'metadata', 'finalizers').length === 0) {
      this.drop(id);
      return cloneJson(next);
    }
    return cloneJson(this.put(next));
  }

  async delete(type: ResourceType, name: string, options: DeleteOptions = {}): Promise<KubernetesObject> {
    const { namespace = '', preconditions, dryRun } = options;
    const [id, object] = this.#find('delete', type, namespace, name);
    if (preconditions?.uid !== undefined && preconditions.uid !== object.metadata?.uid)
      throw new KubernetesApiError(
        `Precondition failed: UID in precondition: ${preconditions.uid}`,
        409,
        'Conflict',
      );
    if (dryRun) return {};
    this.writes.push(`delete ${id}`);
    if (getArray(object, 'metadata', 'finalizers').length === 0) this.drop(id);
    else if (getString(object, 'metadata', 'deletionTimestamp') === '') {
      const deletionTimestamp = `${new Date().toISOString().slice(0, 19)}Z`;
      this.put({ ...object, metadata: { ...object.metadata, deletionTimestamp } });
    }
    return { kind: 'Status', apiVersion: 'v1' };
  }
}
