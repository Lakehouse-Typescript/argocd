/** Moves the fields owned by client-side apply to a server-side apply manager. Port of client-go's csaupgrade. */
import { equalJson, isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import type { JsonPatchOperation } from '../json/patch.ts';
import type { KubernetesObject, ManagedFieldsEntry } from '../kube/types.ts';

const isUpdateBy =
  (manager: string) =>
  (entry: ManagedFieldsEntry): boolean =>
    entry.manager === manager && entry.operation === 'Update';

/** Names of the managers whose updates (not server-side applies) own the field at `path`, given as field names. */
export function updateManagersOf(object: KubernetesObject, path: readonly string[]): string[] {
  const owners = (object.metadata?.managedFields ?? []).filter((entry) => {
    if (entry.operation !== 'Update') return false;
    let node: unknown = entry.fieldsV1;
    for (const name of path) node = own(node, `f:${name}`);
    return isObject(node) && isMember(node);
  });
  return [...new Set(owners.map((entry) => entry.manager ?? ''))];
}

/** True when an update of the manager owns fields of the object. */
export const hasUpdateBy = (object: KubernetesObject, manager: string): boolean =>
  (object.metadata?.managedFields ?? []).some(isUpdateBy(manager));

/**
 * Builds the JSON patch that hands the fields updated by the `from` managers to the server-side apply manager `to`,
 * or returns `undefined` when there is nothing to move. The patch fails with a conflict if the object has changed.
 */
export function upgradeManagedFields(
  object: KubernetesObject,
  from: readonly string[],
  to: string,
): JsonPatchOperation[] | undefined {
  const before = object.metadata?.managedFields;
  if (before === undefined) return undefined;
  let after = before;
  for (const manager of from) after = moveFields(after, manager, to);
  if (equalJson(before, after)) return undefined;
  return [
    { op: 'replace', path: '/metadata/managedFields', value: after.length > 0 ? after : null },
    // Replacing the version instead of testing it makes the server answer with a conflict.
    { op: 'replace', path: '/metadata/resourceVersion', value: object.metadata?.resourceVersion ?? '' },
  ];
}

function moveFields(entries: readonly ManagedFieldsEntry[], from: string, to: string): ManagedFieldsEntry[] {
  // Entries for subresources stay as they are.
  const isSource = (entry: ManagedFieldsEntry): boolean => isUpdateBy(from)(entry) && !entry.subresource;
  let index = entries.findIndex(
    (entry) => entry.manager === to && entry.operation === 'Apply' && !entry.subresource,
  );
  // Without an entry of the new manager, the most recent one of the old manager becomes it.
  if (index === -1) index = entries.findIndex(isSource);
  const target = entries[index];
  if (!target) return [...entries];

  const renamed: ManagedFieldsEntry = { ...target, manager: to, operation: 'Apply' };
  const source = entries.find(
    (entry) => entry !== target && isSource(entry) && entry.apiVersion === target.apiVersion,
  );
  if (source) renamed.fieldsV1 = unionFields(target.fieldsV1 ?? {}, source.fieldsV1 ?? {});
  return entries
    .map((entry) => (entry === target ? renamed : entry))
    .filter((entry) => entry === renamed || !isSource(entry));
}

/** Whether the field itself is owned, and not only fields below it. */
const isMember = (node: JsonObject): boolean => Object.hasOwn(node, '.') || Object.keys(node).length === 0;

/** Joins two sets of fields in the `FieldsV1` format. */
function unionFields(a: JsonObject, b: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of [...Object.entries(a), ...Object.entries(b)]) {
    if (key === '.') continue;
    const other = own(result, key);
    setOwn(result, key, isObject(other) && isObject(value) ? unionNodes(other, value) : value);
  }
  return result;
}

function unionNodes(a: JsonObject, b: JsonObject): JsonObject {
  const fields = unionFields(a, b);
  const isOwned = isMember(a) || isMember(b);
  return isOwned && Object.keys(fields).length > 0 ? { '.': {}, ...fields } : fields;
}
