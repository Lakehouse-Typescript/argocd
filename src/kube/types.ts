/** Basic Kubernetes object types and identifiers. */
import { getObject, getString, isObject, type JsonObject, own } from '../json/index.ts';

/** One entry of `metadata.ownerReferences`. */
export interface OwnerReference {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller?: boolean;
  blockOwnerDeletion?: boolean;
}

/** One entry of `metadata.managedFields`. */
export interface ManagedFieldsEntry {
  manager?: string;
  operation?: 'Apply' | 'Update';
  apiVersion?: string;
  time?: string;
  fieldsType?: string;
  fieldsV1?: JsonObject;
  subresource?: string;
}

/** Standard object metadata. */
export interface ObjectMeta {
  name?: string;
  generateName?: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  creationTimestamp?: string | null;
  deletionTimestamp?: string;
  deletionGracePeriodSeconds?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  finalizers?: string[];
  ownerReferences?: OwnerReference[];
  managedFields?: ManagedFieldsEntry[];
}

/** Any Kubernetes object. */
export interface KubernetesObject {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
  [field: string]: unknown;
}

/** Group, version and kind of an object. The group of core resources is empty. */
export interface GroupVersionKind {
  group: string;
  version: string;
  kind: string;
}

/** Splits an `apiVersion` such as `apps/v1` into group and version. */
export function parseApiVersion(apiVersion: string): { group: string; version: string } {
  const slash = apiVersion.indexOf('/');
  return slash === -1
    ? { group: '', version: apiVersion }
    : { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

/** The `apiVersion` of a group and version. */
export const toApiVersion = (group: string, version: string): string =>
  group === '' ? version : `${group}/${version}`;

/** Group, version and kind of an object. */
export function gvkOf(object: unknown): GroupVersionKind {
  return { ...parseApiVersion(getString(object, 'apiVersion')), kind: getString(object, 'kind') };
}

/** Identifies one resource in a cluster, whatever its API version. */
export interface ResourceKey {
  group: string;
  kind: string;
  namespace: string;
  name: string;
}

/** The key of an object. */
export function resourceKeyOf(object: unknown): ResourceKey {
  const { group, kind } = gvkOf(object);
  return { group, kind, namespace: namespaceOf(object), name: nameOf(object) };
}

/** A resource key as a string, usable as a map key: `group/kind/namespace/name`. */
export const keyText = (key: ResourceKey): string => `${key.group}/${key.kind}/${key.namespace}/${key.name}`;

/** `metadata.name`, or an empty string. */
export const nameOf = (object: unknown): string => getString(object, 'metadata', 'name');
/** `metadata.namespace`, or an empty string. */
export const namespaceOf = (object: unknown): string => getString(object, 'metadata', 'namespace');

/** Like in the original, one value that is not a string makes the whole map invalid, which counts as empty. */
function stringMap(object: unknown, field: string): Record<string, string> {
  const map = getObject(object, 'metadata', field);
  if (!map) return {};
  for (const key in map) if (typeof map[key] !== 'string') return {};
  return map as Record<string, string>;
}

/** `metadata.annotations`, never undefined. */
export const annotationsOf = (object: unknown): Record<string, string> => stringMap(object, 'annotations');
/** `metadata.labels`, never undefined. */
export const labelsOf = (object: unknown): Record<string, string> => stringMap(object, 'labels');

/** One annotation, or `undefined`. */
export const annotationOf = (object: unknown, name: string): string | undefined =>
  own(annotationsOf(object), name) as string | undefined;

/** One label, or `undefined`. */
export const labelOf = (object: unknown, name: string): string | undefined =>
  own(labelsOf(object), name) as string | undefined;

/** Returns a copy with a label or annotation set, or removed when `value` is undefined. */
function withMetadataEntry<T extends object>(
  object: T,
  field: 'labels' | 'annotations',
  name: string,
  value: string | undefined,
): T {
  const metadata = { ...getObject(object, 'metadata') };
  const map: JsonObject = isObject(metadata[field]) ? { ...(metadata[field] as JsonObject) } : {};
  if (value === undefined) delete map[name];
  else map[name] = value;
  if (Object.keys(map).length === 0) delete metadata[field];
  else metadata[field] = map;
  return { ...object, metadata };
}

/** A copy of the object with one annotation set, or removed when `value` is undefined. */
export const withAnnotation = <T extends object>(object: T, name: string, value: string | undefined): T =>
  withMetadataEntry(object, 'annotations', name, value);
/** A copy of the object with one label set, or removed when `value` is undefined. */
export const withLabel = <T extends object>(object: T, name: string, value: string | undefined): T =>
  withMetadataEntry(object, 'labels', name, value);

/** Returns a copy in another namespace; an empty one takes the namespace out. */
export function withNamespace(object: KubernetesObject, namespace: string): KubernetesObject {
  const { namespace: _, ...metadata } = object.metadata ?? {};
  return { ...object, metadata: namespace === '' ? metadata : { ...metadata, namespace } };
}

/** True for custom resource definitions. */
export function isCrd(object: unknown): boolean {
  const { group, kind } = gvkOf(object);
  return group === 'apiextensions.k8s.io' && kind === 'CustomResourceDefinition';
}
