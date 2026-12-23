/** A simple form of `metadata.managedFields`: like the original, except that a list counts as one field. */
import { isObject, type JsonObject } from '../../../src/json/index.ts';
import { applyMergePatch } from '../../../src/json/patch.ts';
import { createTwoWayStrategicPatch } from '../../../src/kube/strategic-merge.ts';
import type { KubernetesObject, ManagedFieldsEntry } from '../../../src/kube/types.ts';

/** Who changed an object and how. */
export interface FieldChange {
  manager: string;
  operation: 'Apply' | 'Update';
  apiVersion: string;
  subresource: string;
  /** What a server-side apply sent. */
  applied?: JsonObject;
}

/** Returns `object` with the fields that the change set added to the entry of the manager. */
export function recordFields(
  change: FieldChange,
  existing: KubernetesObject | undefined,
  object: KubernetesObject,
): KubernetesObject {
  const { manager, operation, apiVersion, subresource, applied } = change;
  const before = object.metadata?.managedFields ?? existing?.metadata?.managedFields ?? [];
  const diff = existing
    ? createTwoWayStrategicPatch(withoutServerFields(existing), withoutServerFields(object))
    : object;
  const fields = fieldsOf(applied ?? diff);
  const isMine = (entry: ManagedFieldsEntry): boolean =>
    entry.manager === manager && entry.operation === operation && (entry.subresource ?? '') === subresource;
  const mine = before.find(isMine)?.fieldsV1;
  const fieldsV1 = applied || !mine ? fields : (applyMergePatch(mine, fields) as JsonObject);
  const managedFields = before.filter((entry) => !isMine(entry));
  if (Object.keys(fieldsV1).length > 0) {
    managedFields.push({
      manager,
      operation,
      apiVersion,
      time: `${new Date().toISOString().slice(0, 19)}Z`,
      fieldsType: 'FieldsV1',
      fieldsV1,
      ...(subresource === '' ? {} : { subresource }),
    });
  }
  return { ...object, metadata: { ...object.metadata, managedFields } };
}

function withoutServerFields(object: KubernetesObject): JsonObject {
  const { labels = {}, annotations = {}, finalizers = [], ownerReferences = [] } = object.metadata ?? {};
  return { ...object, metadata: { labels, annotations, finalizers, ownerReferences } };
}

const OWNED_METADATA = new Set(['labels', 'annotations', 'finalizers', 'ownerReferences']);

function fieldsOf(object: JsonObject, depth: 'root' | 'metadata' | 'other' = 'root'): JsonObject {
  const fields: JsonObject = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined || key.startsWith('$')) continue;
    if (depth === 'root' && (key === 'apiVersion' || key === 'kind')) continue;
    if (depth === 'metadata' && !OWNED_METADATA.has(key)) continue;
    const isMetadata = depth === 'root' && key === 'metadata';
    const inner = isObject(value) ? fieldsOf(value, isMetadata ? 'metadata' : 'other') : {};
    if (isMetadata && Object.keys(inner).length === 0) continue;
    fields[`f:${key}`] = inner;
  }
  return fields;
}

/** The paths of all fields of an entry, as keys of `fieldsV1`. */
export function fieldPaths(fields: JsonObject, path: string[] = []): string[][] {
  const keys = Object.keys(fields);
  if (keys.length === 0) return path.length === 0 ? [] : [path];
  return keys.flatMap((key) => fieldPaths((fields[key] ?? {}) as JsonObject, [...path, key]));
}
