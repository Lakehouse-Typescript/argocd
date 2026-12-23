/** An up-to-date copy of some ConfigMaps or Secrets. */
import { sleep } from '../async.ts';
import { errorMessage } from '../errors.ts';
import { compareStrings } from '../json/index.ts';
import { parseSelector, type Selector } from '../kube/selector.ts';
import { type KubernetesObject, labelsOf, nameOf } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import type { ObjectEvent, ObjectSource, Selection, SettingsKind } from './object-source.ts';

/** A change of one object: `before` is missing for a new object, `after` for a deleted one. */
export interface ObjectChange {
  readonly before: KubernetesObject | undefined;
  readonly after: KubernetesObject | undefined;
}

const MIN_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30_000;

const versionOf = (object: KubernetesObject): bigint | undefined => {
  const version = object.metadata?.resourceVersion ?? '';
  return /^\d+$/.test(version) ? BigInt(version) : undefined;
};

/** True when we have the object already, or a later version of it that we wrote ourselves. */
function isKnown(object: KubernetesObject, current: KubernetesObject): boolean {
  const version = versionOf(object);
  const known = versionOf(current);
  return (
    object.metadata?.uid === current.metadata?.uid &&
    version !== undefined &&
    known !== undefined &&
    version <= known
  );
}

/** Holds the objects in memory and follows their changes. Objects are shared: nobody may change them. */
export class ObjectStore {
  readonly #source: ObjectSource;
  readonly #kind: SettingsKind;
  readonly #selection: Selection;
  readonly #matcher: Selector;
  readonly #logger: Logger;
  readonly #objects = new Map<string, KubernetesObject>();
  /** UIDs of objects that we deleted, until the watch says so too. */
  readonly #deleted = new Set<string>();
  readonly #listeners = new Set<(change: ObjectChange) => void>();
  #sorted: readonly KubernetesObject[] | undefined;

  constructor(source: ObjectSource, kind: SettingsKind, selection: Selection, logger: Logger) {
    this.#source = source;
    this.#kind = kind;
    this.#selection = selection;
    this.#matcher = parseSelector(selection.labelSelector ?? '');
    this.#logger = logger;
  }

  /** Follows the objects until the signal is aborted. `onReady` is called when all objects are known. */
  async run(signal: AbortSignal, onReady: () => void): Promise<void> {
    let delay = MIN_RETRY_DELAY;
    while (!signal.aborted) {
      try {
        for await (const event of this.#source.watch(this.#kind, this.#selection, signal)) {
          this.#apply(event);
          if (event.type === 'SYNC') onReady();
          delay = MIN_RETRY_DELAY;
        }
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error(`Failed to watch ${this.#kind}s: ${errorMessage(error)}`);
      }
      await sleep(delay, signal).catch(() => undefined);
      delay = Math.min(delay * 2, MAX_RETRY_DELAY);
    }
  }

  /** The object of that name, if there is one. */
  get(name: string): KubernetesObject | undefined {
    return this.#objects.get(name);
  }

  /** All objects by name. The list is the same one until something changes. */
  list(): readonly KubernetesObject[] {
    this.#sorted ??= [...this.#objects.values()].sort((a, b) => compareStrings(nameOf(a), nameOf(b)));
    return this.#sorted;
  }

  /** Calls the listener for every change from now on. Returns how to stop that. */
  onChange(listener: (change: ObjectChange) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Takes over an object that was just written, before the watch reports it. */
  put(object: KubernetesObject): void {
    const name = nameOf(object);
    const before = this.#objects.get(name);
    if (before && isKnown(object, before)) return;
    const isSelected = name === (this.#selection.name ?? name) && this.#matcher.matches(labelsOf(object));
    this.#set(name, isSelected ? object : undefined);
  }

  /** Forgets an object that was just deleted. */
  remove(name: string): void {
    const uid = this.#objects.get(name)?.metadata?.uid;
    if (uid !== undefined) this.#deleted.add(uid);
    this.#set(name, undefined);
  }

  #apply(event: ObjectEvent): void {
    if (event.type === 'SYNC') {
      this.#replaceAll(event.objects);
      return;
    }
    const { object } = event;
    const uid = object.metadata?.uid ?? '';
    if (event.type === 'DELETED') {
      this.#deleted.delete(uid);
      if (this.#objects.get(nameOf(object))?.metadata?.uid === object.metadata?.uid)
        this.#set(nameOf(object), undefined);
    } else if (!this.#deleted.has(uid)) this.put(object);
  }

  #replaceAll(objects: readonly KubernetesObject[]): void {
    this.#deleted.clear();
    const names = new Set(objects.map(nameOf));
    for (const name of [...this.#objects.keys()]) if (!names.has(name)) this.#set(name, undefined);
    for (const object of objects) this.put(object);
  }

  #set(name: string, after: KubernetesObject | undefined): void {
    const before = this.#objects.get(name);
    if (before === undefined && after === undefined) return;
    if (after) this.#objects.set(name, after);
    else this.#objects.delete(name);
    this.#sorted = undefined;
    for (const listener of this.#listeners) {
      try {
        listener({ before, after });
      } catch (error) {
        this.#logger.error(`Failed to handle a changed ${this.#kind}: ${errorMessage(error)}`);
      }
    }
  }
}
