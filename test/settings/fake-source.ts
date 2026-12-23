/** ConfigMaps and Secrets in memory that behave like those of a real cluster. */
import { ArgoError } from '../../src/errors.ts';
import { cloneJson } from '../../src/json/index.ts';
import { parseSelector } from '../../src/kube/selector.ts';
import { type KubernetesObject, labelsOf, nameOf } from '../../src/kube/types.ts';
import type { ObjectEvent, ObjectSource, Selection, SettingsKind } from '../../src/settings/object-source.ts';

type Texts = Record<string, string>;

/** The objects that a test starts with, in the notation of the Go oracle. */
export interface World {
  /** Data of `argocd-cm`. */
  readonly Data?: Texts;
  /** Data of `argocd-secret`. */
  readonly Secret?: Texts;
  /** Other secrets that are part of Argo CD. */
  readonly Secrets?: Record<string, Texts>;
  readonly Others?: Record<string, { Labels?: Texts; Annotations?: Texts; Data?: Texts }>;
  readonly ConfigMaps?: Record<string, Texts>;
}

const PART_OF = { 'app.kubernetes.io/part-of': 'argocd' };

/** A secret from texts. */
export const secretOf = (
  name: string,
  data: Texts,
  labels: Texts = {},
  annotations: Texts = {},
): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name, labels, annotations },
  data: Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, Buffer.from(value).toString('base64')]),
  ),
});

/** A ConfigMap that is part of Argo CD. */
export const configMapOf = (name: string, data: Texts, labels: Texts = PART_OF): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, labels },
  data,
});

/** All objects of a world. */
export const objectsOf = (world: World): KubernetesObject[] => [
  configMapOf('argocd-cm', world.Data ?? {}),
  secretOf('argocd-secret', world.Secret ?? {}, PART_OF),
  ...Object.entries(world.ConfigMaps ?? {}).map(([name, data]) => configMapOf(name, data)),
  ...Object.entries(world.Secrets ?? {}).map(([name, data]) => secretOf(name, data, PART_OF)),
  ...Object.entries(world.Others ?? {}).map(([name, { Data = {}, Labels, Annotations }]) =>
    secretOf(name, Data, Labels, Annotations),
  ),
];

interface Watcher {
  readonly kind: SettingsKind;
  readonly selection: Selection;
  readonly queue: ObjectEvent[];
  wake(): void;
}

export class FakeSource implements ObjectSource {
  readonly namespace = 'argocd';
  readonly objects = new Map<string, KubernetesObject>();
  /** Kinds and names of all writes, such as `update Secret/argocd-secret`. */
  readonly writes: string[] = [];
  /** Throw from here to let a request fail. */
  beforeWrite: (object: KubernetesObject) => void = () => undefined;
  readonly #watchers = new Set<Watcher>();
  #version = 1;

  constructor(objects: readonly KubernetesObject[] = []) {
    for (const object of objects) this.#store(object, undefined);
  }

  #key = (kind: unknown, name: string): string => `${String(kind)}/${name}`;

  #store(object: KubernetesObject, before: KubernetesObject | undefined): KubernetesObject {
    const version = String(++this.#version);
    const stored = {
      ...cloneJson(object),
      metadata: {
        uid: `uid-${version}`,
        creationTimestamp: '2026-01-01T00:00:00Z',
        ...before?.metadata,
        ...cloneJson(object.metadata ?? {}),
        namespace: this.namespace,
        resourceVersion: version,
      },
    };
    this.objects.set(this.#key(object.kind, nameOf(object)), stored);
    return stored;
  }

  #notify(before: KubernetesObject | undefined, after: KubernetesObject | undefined): void {
    for (const watcher of this.#watchers) {
      const was = before !== undefined && matches(watcher, before);
      const is = after !== undefined && matches(watcher, after);
      if (is) watcher.queue.push({ type: was ? 'MODIFIED' : 'ADDED', object: after });
      else if (was) watcher.queue.push({ type: 'DELETED', object: before });
      watcher.wake();
    }
  }

  /** Changes an object like another program would do. */
  put(object: KubernetesObject): KubernetesObject {
    const before = this.objects.get(this.#key(object.kind, nameOf(object)));
    const stored = this.#store(object, before);
    this.#notify(before, stored);
    return stored;
  }

  /** Deletes an object like another program would do. */
  remove(kind: SettingsKind, name: string): void {
    const before = this.objects.get(this.#key(kind, name));
    this.objects.delete(this.#key(kind, name));
    this.#notify(before, undefined);
  }

  /** Ends all watches, as if the connection was lost. */
  disconnect(): void {
    for (const watcher of [...this.#watchers]) {
      this.#watchers.delete(watcher);
      watcher.wake();
    }
  }

  async get(kind: SettingsKind, name: string): Promise<KubernetesObject> {
    const object = this.objects.get(this.#key(kind, name));
    if (object) return object;
    throw new ArgoError('NOT_FOUND', `${kind.toLowerCase()}s "${name}" not found`);
  }

  async create(object: KubernetesObject): Promise<KubernetesObject> {
    this.beforeWrite(object);
    const key = this.#key(object.kind, nameOf(object));
    if (this.objects.has(key))
      throw new ArgoError(
        'ALREADY_EXISTS',
        `${String(object.kind).toLowerCase()}s "${nameOf(object)}" already exists`,
      );
    this.writes.push(`create ${key}`);
    return this.put(object);
  }

  async update(object: KubernetesObject): Promise<KubernetesObject> {
    this.beforeWrite(object);
    const key = this.#key(object.kind, nameOf(object));
    const current = await this.get(object.kind as SettingsKind, nameOf(object));
    if (current.metadata?.resourceVersion !== object.metadata?.resourceVersion)
      throw new ArgoError(
        'CONFLICT',
        `Operation cannot be fulfilled on ${key}: the object has been modified`,
      );
    this.writes.push(`update ${key}`);
    return this.put(object);
  }

  async delete(kind: SettingsKind, name: string): Promise<void> {
    await this.get(kind, name);
    this.writes.push(`delete ${this.#key(kind, name)}`);
    this.remove(kind, name);
  }

  async *watch(kind: SettingsKind, selection: Selection, signal: AbortSignal): AsyncGenerator<ObjectEvent> {
    let wake = (): void => undefined;
    const watcher: Watcher = { kind, selection, queue: [], wake: () => wake() };
    const objects = [...this.objects.values()].filter((object) => matches(watcher, object));
    this.#watchers.add(watcher);
    const stop = (): void => wake();
    signal.addEventListener('abort', stop);
    try {
      yield { type: 'SYNC', objects };
      while (!signal.aborted) {
        const event = watcher.queue.shift();
        if (event) yield event;
        else if (!this.#watchers.has(watcher)) return;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    } finally {
      signal.removeEventListener('abort', stop);
      this.#watchers.delete(watcher);
    }
  }
}

function matches({ kind, selection }: Watcher, object: KubernetesObject): boolean {
  return (
    object.kind === kind &&
    nameOf(object) === (selection.name ?? nameOf(object)) &&
    parseSelector(selection.labelSelector ?? '').matches(labelsOf(object))
  );
}
