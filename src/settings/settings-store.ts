/** The ConfigMaps and Secrets of Argo CD, kept in memory. */
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ObjectSource, Selection, SettingsKind } from './object-source.ts';
import { ObjectStore } from './object-store.ts';

/** Says what a secret is for: `cluster`, `repository`, `repo-creds` and so on. */
export const SECRET_TYPE_LABEL = 'argocd.argoproj.io/secret-type';

/** The label of all objects with settings. */
const PART_OF_ARGOCD = 'app.kubernetes.io/part-of=argocd';

const CLUSTERS = `${SECRET_TYPE_LABEL}=cluster`;

/** Options of {@link SettingsStore.open}. */
export interface StoreOptions {
  readonly logger?: Logger;
  /** Stops waiting for the first answer of the cluster, and later closes the store. */
  readonly signal?: AbortSignal;
}

/**
 * Follows the objects with settings, so that reading them never needs the API server. What was written through the
 * store can be read at once. Objects are shared: change copies only.
 */
export class SettingsStore implements AsyncDisposable {
  readonly namespace: string;
  /** ConfigMaps that are part of Argo CD. */
  readonly configMaps: ObjectStore;
  /** All secrets of the namespace except for those of clusters. */
  readonly secrets: ObjectStore;
  /** Secrets that describe a cluster. */
  readonly clusterSecrets: ObjectStore;
  readonly #source: ObjectSource;
  readonly #stop = new AbortController();
  #following: Promise<unknown> = Promise.resolve();

  private constructor(source: ObjectSource, logger: Logger) {
    const store = (kind: SettingsKind, selection: Selection) =>
      new ObjectStore(source, kind, selection, logger);
    this.#source = source;
    this.namespace = source.namespace;
    this.configMaps = store('ConfigMap', { labelSelector: PART_OF_ARGOCD });
    this.secrets = store('Secret', { labelSelector: `${SECRET_TYPE_LABEL}!=cluster` });
    this.clusterSecrets = store('Secret', { labelSelector: CLUSTERS });
  }

  /** Starts to follow the objects and waits until all are known. */
  static async open(source: ObjectSource, options: StoreOptions = {}): Promise<SettingsStore> {
    const { logger = silentLogger, signal } = options;
    throwIfAborted(signal);
    const store = new SettingsStore(source, logger);
    try {
      await store.#start(signal);
    } catch (error) {
      await store.close();
      throw error;
    }
    return store;
  }

  async #start(signal: AbortSignal | undefined): Promise<void> {
    const stop = (): void => this.#stop.abort(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    const { signal: stopped } = this.#stop;
    stopped.addEventListener('abort', () => signal?.removeEventListener('abort', stop), { once: true });

    const loops: Promise<void>[] = [];
    const ready = [this.configMaps, this.secrets, this.clusterSecrets].map(
      (store) => new Promise<void>((resolve) => loops.push(store.run(stopped, resolve))),
    );
    this.#following = Promise.all(loops);
    await Promise.race([Promise.all(ready), this.#following]);
    throwIfAborted(stopped);
  }

  /** A ConfigMap that is part of Argo CD. Throws NOT_FOUND. */
  getConfigMap(name: string): KubernetesObject {
    const object = this.configMaps.get(name);
    if (object) return object;
    throw new ArgoError('NOT_FOUND', `configmap "${name}" not found`);
  }

  /** A secret of any type, except for those of clusters. Throws NOT_FOUND. */
  getSecret(name: string): KubernetesObject {
    const object = this.secrets.get(name);
    if (object) return object;
    throw new ArgoError('NOT_FOUND', `secret "${name}" not found`);
  }

  /** Creates an object that has no `metadata.resourceVersion`, or updates one that has. Returns what was stored. */
  async save(object: KubernetesObject, signal?: AbortSignal): Promise<KubernetesObject> {
    const isNew = object.metadata?.resourceVersion === undefined;
    const stored = isNew
      ? await this.#source.create(object, signal)
      : await this.#source.update(object, signal);
    this.#put(stored);
    return stored;
  }

  /** Deletes a secret. Throws NOT_FOUND. */
  async deleteSecret(name: string, signal?: AbortSignal): Promise<void> {
    await this.#source.delete('Secret', name, signal);
    this.secrets.remove(name);
    this.clusterSecrets.remove(name);
  }

  /** Reads an object from the API server, for example after another program changed it. Throws NOT_FOUND. */
  async refresh(kind: SettingsKind, name: string, signal?: AbortSignal): Promise<KubernetesObject> {
    const object = await this.#source.get(kind, name, signal);
    this.#put(object);
    return object;
  }

  #put(object: KubernetesObject): void {
    if (object.kind === 'ConfigMap') {
      this.configMaps.put(object);
      return;
    }
    this.secrets.put(object);
    this.clusterSecrets.put(object);
  }

  /** Stops following the objects. */
  async close(): Promise<void> {
    this.#stop.abort();
    await this.#following;
  }

  /** The same as {@link close}. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** A new object that {@link SettingsStore.save} can create. */
export const newObject = (kind: SettingsKind, name: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind,
  metadata: { name },
});

/** True for the ConfigMap `argocd-cm`. */
export const isMainConfigMap = (object: KubernetesObject): boolean => nameOf(object) === 'argocd-cm';
