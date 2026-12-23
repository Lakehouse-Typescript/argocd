/** How the settings reach the ConfigMaps and Secrets in the namespace of Argo CD. */
import type { KubernetesObject } from '../kube/types.ts';

/** Kinds of objects that hold settings. */
export type SettingsKind = 'ConfigMap' | 'Secret';

/** Which objects of a kind to follow. */
export interface Selection {
  /** Only objects whose labels match. */
  readonly labelSelector?: string;
  /** Only the object of this name. */
  readonly name?: string;
}

/** `SYNC` brings all objects there are and replaces everything known before; the others change one object. */
export type ObjectEvent =
  | { readonly type: 'SYNC'; readonly objects: readonly KubernetesObject[] }
  | { readonly type: 'ADDED' | 'MODIFIED' | 'DELETED'; readonly object: KubernetesObject };

/** Reads and writes ConfigMaps and Secrets of one namespace. Objects are plain JSON as the API server returns it. */
export interface ObjectSource {
  /** The namespace of all objects. */
  readonly namespace: string;
  /** Throws NOT_FOUND. */
  get(kind: SettingsKind, name: string, signal?: AbortSignal): Promise<KubernetesObject>;
  /** Returns the object as it was stored. Throws ALREADY_EXISTS or CONFLICT when there is one of that name. */
  create(object: KubernetesObject, signal?: AbortSignal): Promise<KubernetesObject>;
  /** Returns the object as it was stored. Throws CONFLICT when `metadata.resourceVersion` is not the latest one. */
  update(object: KubernetesObject, signal?: AbortSignal): Promise<KubernetesObject>;
  /** Throws NOT_FOUND. */
  delete(kind: SettingsKind, name: string, signal?: AbortSignal): Promise<void>;
  /**
   * Follows the selected objects, starting with a `SYNC` event. May end or throw when the connection is lost: the
   * caller then starts again.
   */
  watch(kind: SettingsKind, selection: Selection, signal: AbortSignal): AsyncIterable<ObjectEvent>;
}
