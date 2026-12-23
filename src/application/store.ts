/** Up-to-date copies of applications, projects and other objects of Argo CD, which only change through events. */
import { sleep } from '../async.ts';
import { errorMessage } from '../errors.ts';
import type { ObjectMeta } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';

/** An object that a store can hold. */
export interface StoredObject {
  metadata: ObjectMeta;
}

/** `SYNC` brings all objects there are and replaces everything known before; the others change one object. */
export type StoreEvent<T> =
  { type: 'SYNC'; objects: readonly T[] } | { type: 'ADDED' | 'MODIFIED' | 'DELETED'; object: T };

/** A change that the API server reported: `before` is missing for a new object, `after` for one that is gone. */
export interface StoreChange<T> {
  before: T | undefined;
  after: T | undefined;
}

interface Entry<T> {
  /** The newest version we know, which may be one that we wrote ourselves. */
  current: T;
  /** The version that the API server reported last. */
  reported: T;
}

const MIN_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30_000;

/** `namespace/name` of an object. */
export const storeKey = ({ metadata }: StoredObject): string =>
  `${metadata.namespace ?? ''}/${metadata.name ?? ''}`;

/** Holds the objects of one kind by namespace and name. They are shared, so nobody may change them. */
export class ResourceStore<T extends StoredObject> {
  readonly #entries = new Map<string, Entry<T>>();
  /** UIDs of objects that we know to be gone, until the API server says so too. */
  readonly #gone = new Set<string>();
  readonly #listeners = new Set<(change: StoreChange<T>) => void>();
  readonly #logger: Logger;

  constructor(logger: Logger = silentLogger) {
    this.#logger = logger;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The newest known version of an object by its {@link storeKey}. */
  get(key: string): T | undefined {
    return this.#entries.get(key)?.current;
  }

  *values(): Generator<T, void, undefined> {
    for (const { current } of this.#entries.values()) yield current;
  }

  /** Calls the listener for every change that the API server reports. Returns how to stop that. */
  onChange(listener: (change: StoreChange<T>) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Takes over an object that was just written, so that nobody works with the old one until the API server reports
   * the change. An object that is not in the store has been deleted in the meantime and stays out.
   */
  writeBack(object: T): void {
    const entry = this.#entries.get(storeKey(object));
    if (entry && isSameObject(entry.current, object) && !isOlder(object, entry.current))
      entry.current = object;
  }

  /** Forgets an object that the API server no longer has. Returns false when the store has another one. */
  evict(object: T): boolean {
    const key = storeKey(object);
    const entry = this.#entries.get(key);
    if (!entry || !isSameObject(entry.current, object)) return false;
    this.#entries.delete(key);
    if (object.metadata.uid) this.#gone.add(object.metadata.uid);
    return true;
  }

  /** Follows the objects until the signal is aborted. `onReady` is called whenever all objects are known. */
  async follow(
    watch: (signal: AbortSignal) => AsyncIterable<StoreEvent<T>>,
    signal: AbortSignal,
    onReady: () => void = () => undefined,
  ): Promise<void> {
    let delay = MIN_RETRY_DELAY;
    while (!signal.aborted) {
      try {
        for await (const event of watch(signal)) {
          this.apply(event);
          if (event.type === 'SYNC') onReady();
          delay = MIN_RETRY_DELAY;
        }
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error(`Failed to watch: ${errorMessage(error)}`);
      }
      await sleep(delay, signal).catch(() => undefined);
      delay = Math.min(delay * 2, MAX_RETRY_DELAY);
    }
  }

  /** Takes over what the API server reports. */
  apply(event: StoreEvent<T>): void {
    if (event.type !== 'SYNC') {
      if (event.type === 'DELETED') this.#delete(event.object);
      else this.#report(event.object);
      return;
    }
    this.#gone.clear();
    const keys = new Set(event.objects.map(storeKey));
    for (const [key, { current }] of [...this.#entries]) if (!keys.has(key)) this.#delete(current);
    for (const object of event.objects) this.#report(object);
  }

  #delete(object: T): void {
    this.#gone.delete(object.metadata.uid ?? '');
    const key = storeKey(object);
    const entry = this.#entries.get(key);
    if (!entry || !isSameObject(entry.current, object)) return;
    this.#entries.delete(key);
    this.#notify({ before: entry.reported, after: undefined });
  }

  #report(object: T): void {
    if (this.#gone.has(object.metadata.uid ?? '')) return;
    const key = storeKey(object);
    const entry = this.#entries.get(key);
    const isNewer = entry && isSameObject(entry.current, object) && isOlder(object, entry.current);
    const current = isNewer ? entry.current : object;
    this.#entries.set(key, { current, reported: object });
    this.#notify({ before: entry?.reported, after: current });
  }

  #notify(change: StoreChange<T>): void {
    for (const listener of this.#listeners) {
      try {
        listener(change);
      } catch (error) {
        this.#logger.error(`Failed to handle a change: ${errorMessage(error)}`);
      }
    }
  }
}

const isSameObject = (a: StoredObject, b: StoredObject): boolean => a.metadata.uid === b.metadata.uid;

/** Resource versions are whole numbers that grow with every change, although Kubernetes would not promise that. */
function isOlder(a: StoredObject, b: StoredObject): boolean {
  const [first = '', second = ''] = [a.metadata.resourceVersion, b.metadata.resourceVersion];
  if (!/^\d+$/.test(first) || !/^\d+$/.test(second)) return false;
  return first.length === second.length ? first < second : first.length < second.length;
}
