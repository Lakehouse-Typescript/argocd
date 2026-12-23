/**
 * Strategic merge patches, ported from `k8s.io/apimachinery/pkg/util/strategicpatch`.
 *
 * A strategic merge patch merges lists such as `containers` by a key (`name`) instead of replacing them. Which lists
 * merge comes from the built-in type schema.
 *
 * The Go library stops with an error at an object or list whose field the schema does not know, and at lists that
 * repeat a merge key in some combinations. So does the strict mode here. Without it such a field is treated like in a
 * JSON merge patch (objects merge, lists are replaced).
 */
import { ArgoError } from '../errors.ts';
import {
  cloneJson,
  compareStrings,
  equalJson,
  isObject,
  type JsonObject,
  own,
  setOwn,
} from '../json/index.ts';
import { goSort } from './go-sort.ts';
import { elementStruct, findField, type StructSchema, structForObject } from './typed.ts';

/** A field that the schema does not have. It may come from a newer Kubernetes. */
export class UnknownFieldError extends ArgoError {
  constructor(struct: StructSchema | undefined, field: string) {
    const name = struct?.name.replace(/^.*\./, '') ?? '';
    super('INVALID_ARGUMENT', `unable to find api field in struct ${name} for the json field "${field}"`);
  }
}

const DIRECTIVE = '$patch';
const RETAIN_KEYS = '$retainKeys';
const DELETE_PREFIX = '$deleteFromPrimitiveList/';
const ORDER_PREFIX = '$setElementOrder/';

type FieldMeta = {
  struct: StructSchema | undefined;
  strategy: 'merge' | 'replace' | '';
  retainKeys: boolean;
  mergeKey: string;
};
const UNKNOWN_FIELD: FieldMeta = { struct: undefined, strategy: '', retainKeys: false, mergeKey: '' };

function lookup(struct: StructSchema | undefined, key: string, strict: boolean): FieldMeta {
  const field = struct && findField(struct, key);
  if (!field) {
    if (strict && !struct?.isOpen) throw new UnknownFieldError(struct, key);
    return UNKNOWN_FIELD;
  }
  return {
    struct: field.struct ?? elementStruct(field.type),
    strategy: field.patchStrategies.includes('merge')
      ? 'merge'
      : field.patchStrategies.includes('replace')
        ? 'replace'
        : '',
    retainKeys: field.patchStrategies.includes('retainKeys'),
    mergeKey: field.mergeKey,
  };
}

type DiffOptions = {
  setElementOrder: boolean;
  ignoreChangesAndAdditions: boolean;
  ignoreDeletions: boolean;
  buildRetainKeys: boolean;
  strict: boolean;
};
type MergeOptions = { mergeParallelList: boolean; ignoreUnmatchedNulls: boolean; strict: boolean };

const bad = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
const isMapList = (...lists: unknown[][]): boolean => {
  const items = lists.flat();
  if (items.length === 0) return false;
  const maps = items.filter(isObject).length;
  if (maps !== 0 && maps !== items.length) throw bad('list element types are not identical');
  if (items.some(Array.isArray)) throw bad('lists of lists are not supported');
  return maps > 0;
};

function keyOf(item: unknown, mergeKey: string): unknown {
  if (!isObject(item)) throw bad('invalid patch: expected a list of objects');
  const value = own(item, mergeKey);
  if (value === undefined)
    throw bad(`map: ${JSON.stringify(item)} does not contain declared merge key: ${mergeKey}`);
  return value;
}

const sameScalar = (a: unknown, b: unknown): boolean => a === b || (typeof a !== 'object' && equalJson(a, b));
const printed = (value: unknown): string => (value === null || value === undefined ? '<nil>' : String(value));
const jsonKind = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value;

function sortScalars(list: readonly unknown[]): unknown[] {
  return [...list].sort((a, b) => compareStrings(printed(a), printed(b)));
}

/** Sorts objects by their merge key; objects with the same key go where Go's sort leaves them. */
function sortByMergeKey(list: readonly unknown[], mergeKey: string): JsonObject[] {
  const keyed = list.map((item) => ({ item: item as JsonObject, name: printed(keyOf(item, mergeKey)) }));
  return goSort(keyed, (a, b) => compareStrings(a.name, b.name) <= 0).map(({ item }) => item);
}

const deduplicate = (list: readonly unknown[]): unknown[] => [...new Set(list)];

// ---------------------------------------------------------------------------------------------------------------
// Creating patches

function diffMaps(
  original: JsonObject,
  modified: JsonObject,
  struct: StructSchema | undefined,
  options: DiffOptions,
): JsonObject {
  const patch: JsonObject = {};
  const retained: string[] = [];
  for (const key of Object.keys(modified)) {
    const next = modified[key];
    if (next === undefined) continue;
    if (options.buildRetainKeys && next !== null) retained.push(key);
    const previous = own(original, key);
    if (previous === undefined) {
      if (!options.ignoreChangesAndAdditions) setOwn(patch, key, next);
      continue;
    }
    if (key === DIRECTIVE) {
      if (previous !== next) patch[DIRECTIVE] = next;
      continue;
    }
    if (isObject(previous) && isObject(next)) {
      if (options.strict && !(struct && findField(struct, key)) && equalJson(previous, next)) continue;
      const meta = lookup(struct, key, options.strict);
      if (meta.strategy === 'replace') {
        if (!options.ignoreChangesAndAdditions) setOwn(patch, key, next);
        continue;
      }
      const nested = diffMaps(previous, next, meta.struct, { ...options, buildRetainKeys: meta.retainKeys });
      if (Object.keys(nested).length > 0) setOwn(patch, key, nested);
    } else if (Array.isArray(previous) && Array.isArray(next)) {
      if (options.strict && !(struct && findField(struct, key)) && equalJson(previous, next)) continue;
      const meta = lookup(struct, key, options.strict);
      if (meta.strategy === 'merge') diffMergedList(key, previous, next, meta, patch, options);
      else if (!options.ignoreChangesAndAdditions && !equalJson(previous, next)) setOwn(patch, key, next);
    } else if (!options.ignoreChangesAndAdditions && !equalJson(previous, next)) setOwn(patch, key, next);
  }
  if (!options.ignoreDeletions) {
    for (const key of Object.keys(original)) {
      if (original[key] !== undefined && own(modified, key) === undefined) setOwn(patch, key, null);
    }
  }
  if (retained.length > 0) {
    const removesField = Object.keys(original).some(
      (key) => !isNil(original[key]) && own(modified, key) === undefined,
    );
    if (Object.keys(patch).length > 0 || removesField) patch[RETAIN_KEYS] = sortScalars(retained);
  }
  return patch;
}

const isNil = (value: unknown): boolean => value === undefined || value === null;

function diffMergedList(
  key: string,
  original: unknown[],
  modified: unknown[],
  meta: FieldMeta,
  patch: JsonObject,
  options: DiffOptions,
): void {
  if (original.length === 0) {
    if (modified.length > 0 && !options.ignoreChangesAndAdditions) setOwn(patch, key, modified);
    return;
  }
  if (isMapList(original, modified)) {
    const { mergeKey } = meta;
    const { changes, deletions } = diffListsOfMaps(original, modified, meta, {
      ...options,
      buildRetainKeys: meta.retainKeys,
    });
    const list = [...sortByOrder(changes, modified, mergeKey), ...deletions];
    const orderSame =
      original.length === modified.length &&
      modified.every((item, i) => sameScalar(keyOf(original[i], mergeKey), keyOf(item, mergeKey)));
    if (list.length > 0) setOwn(patch, key, list);
    if (
      options.setElementOrder &&
      ((!options.ignoreChangesAndAdditions && (list.length > 0 || !orderSame)) ||
        (!options.ignoreDeletions && list.length > 0)) &&
      modified.length > 0
    ) {
      patch[ORDER_PREFIX + key] = modified.map((item) => ({ [mergeKey]: keyOf(item, mergeKey) }));
    }
    return;
  }
  const before = new Map<string, number>();
  for (const item of original) before.set(printed(item), (before.get(printed(item)) ?? 0) + 1);
  const additions: unknown[] = [];
  for (const item of sortScalars(modified)) {
    const count = before.get(printed(item)) ?? 0;
    if (count > 0) before.set(printed(item), count - 1);
    else additions.push(item);
  }
  const deletions = deduplicate(
    sortScalars(original).filter((item) => {
      const count = before.get(printed(item)) ?? 0;
      if (count === 0) return false;
      before.set(printed(item), count - 1);
      return true;
    }),
  );
  if (!options.ignoreChangesAndAdditions && additions.length > 0)
    setOwn(patch, key, sortByOrder(additions, modified, ''));
  const deletes = !options.ignoreDeletions && deletions.length > 0;
  if (deletes) patch[DELETE_PREFIX + key] = deletions;
  if (
    options.setElementOrder &&
    // Compared with the sorted list: that is what the Go code ends up doing.
    (deletes || (!options.ignoreChangesAndAdditions && !equalJson(sortScalars(original), modified))) &&
    modified.length > 0
  ) {
    patch[ORDER_PREFIX + key] = modified;
  }
}

function diffListsOfMaps(
  original: unknown[],
  modified: unknown[],
  meta: FieldMeta,
  options: DiffOptions,
): { changes: unknown[]; deletions: unknown[] } {
  const { mergeKey, struct } = meta;
  const before = sortByMergeKey(original, mergeKey);
  const after = sortByMergeKey(modified, mergeKey);
  const changes: unknown[] = [];
  const deletions: unknown[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    const left = before[i];
    const right = after[j];
    const order =
      left === undefined
        ? 1
        : right === undefined
          ? -1
          : compareStrings(printed(left[mergeKey]), printed(right[mergeKey]));
    if (order === 0) {
      const nested = diffMaps(left!, right!, struct, options);
      if (Object.keys(nested).length > 0) {
        nested[mergeKey] = right![mergeKey];
        changes.push(nested);
      }
      i++;
      j++;
    } else if (order > 0) {
      if (!options.ignoreChangesAndAdditions) changes.push(right);
      j++;
    } else {
      if (!options.ignoreDeletions) deletions.push({ [mergeKey]: left![mergeKey], [DIRECTIVE]: 'delete' });
      i++;
    }
  }
  return { changes, deletions };
}

// ---------------------------------------------------------------------------------------------------------------
// List order

function indexIn(order: readonly unknown[], item: unknown, mergeKey: string): number {
  const value = mergeKey === '' ? item : own(item, mergeKey);
  return order.findIndex((other) => sameScalar(mergeKey === '' ? other : own(other, mergeKey), value));
}

const isDeleteDirective = (item: unknown): boolean => own(item, DIRECTIVE) === 'delete';

/** Sorts a list by the position of its items in `order`; delete directives go last. */
function sortByOrder(list: readonly unknown[], order: readonly unknown[], mergeKey: string): unknown[] {
  const keep = mergeKey === '' ? [...list] : list.filter((item) => !isDeleteDirective(item));
  const positions = new Map(keep.map((item) => [item, indexIn(order, item, mergeKey)] as const));
  keep.sort((a, b) => {
    const x = positions.get(a)!;
    const y = positions.get(b)!;
    return x >= 0 && y >= 0 ? x - y : 0;
  });
  return mergeKey === '' ? keep : [...keep, ...list.filter(isDeleteDirective)];
}

function mergeOrder(
  patch: unknown[],
  serverOnly: unknown[],
  serverOrder: readonly unknown[],
  mergeKey: string,
): unknown[] {
  const result: unknown[] = [];
  let i = 0;
  let j = 0;
  while (i < serverOnly.length || j < patch.length) {
    if (i >= serverOnly.length) result.push(patch[j++]);
    else if (j >= patch.length) result.push(serverOnly[i++]);
    else {
      const left = indexIn(serverOrder, serverOnly[i], mergeKey);
      const right = indexIn(serverOrder, patch[j], mergeKey);
      if (left >= 0 && right >= 0 && left < right) result.push(serverOnly[i++]);
      else result.push(patch[j++]);
    }
  }
  return result;
}

function normalizeOrder(
  merged: unknown[],
  order: readonly unknown[],
  serverOrder: readonly unknown[],
  mergeKey: string,
): unknown[] {
  const inPatch = merged.filter((item) => indexIn(order, item, mergeKey) >= 0);
  const serverOnly = merged.filter((item) => indexIn(order, item, mergeKey) < 0);
  return mergeOrder(
    sortByOrder(inPatch, order, mergeKey),
    sortByOrder(serverOnly, serverOrder, mergeKey),
    serverOrder,
    mergeKey,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Applying patches. These functions own `original` and `patch` and change them; callers pass copies.

const REMOVED = Symbol('removed');

function removeDirectives(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(removeDirectives).filter((item) => item !== REMOVED);
  if (!isObject(value)) return value;
  if (Object.hasOwn(value, DIRECTIVE)) return REMOVED;
  const result: JsonObject = {};
  for (const key of Object.keys(value)) {
    const item = removeDirectives(value[key]);
    if (item !== REMOVED) setOwn(result, key, item);
  }
  return result;
}

function discardNulls(value: unknown): void {
  if (Array.isArray(value)) value.forEach(discardNulls);
  else if (isObject(value)) {
    for (const key of Object.keys(value)) {
      if (value[key] === null) delete value[key];
      else discardNulls(value[key]);
    }
  }
}

function applyRetainKeys(original: JsonObject, patch: JsonObject, options: MergeOptions): void {
  const retained = own(patch, RETAIN_KEYS);
  if (retained === undefined) return;
  delete patch[RETAIN_KEYS];
  if (!options.mergeParallelList) {
    original[RETAIN_KEYS] ??= retained;
    if (!equalJson(original[RETAIN_KEYS], retained)) throw bad('the patches retain different keys');
    return;
  }
  if (!Array.isArray(retained)) throw bad('invalid patch format of retainKeys');
  const keep = new Set(retained);
  for (const key of Object.keys(patch)) {
    const isDirective = key.startsWith(DELETE_PREFIX) || key.startsWith(ORDER_PREFIX);
    if (patch[key] !== null && !isDirective && !keep.has(key))
      throw bad('invalid patch format of retainKeys');
  }
  for (const key of Object.keys(original)) if (!keep.has(key)) delete original[key];
}

/** True when the items of a patch list come in the order of the `$setElementOrder` list. */
function followsOrder(changes: unknown[], order: unknown[], mergeKey: string): boolean {
  const items = mergeKey === '' ? changes : changes.filter((item) => !isDeleteDirective(item));
  if (order.length === 0) return true;
  let i = 0;
  let j = 0;
  while (i < items.length && j < order.length) {
    const item = items[i];
    if (isObject(item) && Object.hasOwn(item, DIRECTIVE)) i++;
    else if (
      sameScalar(
        mergeKey === '' ? item : keyOf(item, mergeKey),
        mergeKey === '' ? order[j++] : keyOf(order[j++], mergeKey),
      )
    )
      i++;
  }
  return i >= items.length;
}

function applyElementOrder(
  original: JsonObject,
  patch: JsonObject,
  struct: StructSchema | undefined,
  options: MergeOptions,
): void {
  for (const orderKey of Object.keys(patch)) {
    if (!orderKey.startsWith(ORDER_PREFIX)) continue;
    const order = patch[orderKey];
    if (!Array.isArray(order)) throw bad('invalid patch format of setElementOrder list');
    if (!options.mergeParallelList) {
      original[orderKey] ??= order;
      if (!equalJson(original[orderKey], order)) throw bad('invalid patch format of setElementOrder list');
    }
    delete patch[orderKey];
    const key = orderKey.slice(ORDER_PREFIX.length);
    const existing = own(original, key);
    const changes = own(patch, key);
    if (existing === undefined && changes === undefined) continue;
    if (
      (existing !== undefined && !Array.isArray(existing)) ||
      (changes !== undefined && !Array.isArray(changes))
    ) {
      if (!options.strict && (existing === null || changes === null)) continue;
      throw bad(`expected a list in field ${key}`);
    }
    const meta = lookup(struct, key, options.strict);
    if (options.strict && !followsOrder((changes ?? []) as unknown[], order, meta.mergeKey)) {
      throw bad(`the order in patch list ${key} does not match the ${ORDER_PREFIX} list`);
    }
    const existingList = (existing ?? []) as unknown[];
    let merged: unknown[];
    if (changes === undefined) merged = existingList;
    else if (existing === undefined) merged = removeDirectives(changes) as unknown[];
    else merged = mergeList(existingList, changes as unknown[], meta, options, false);
    original[key] = normalizeOrder(merged, order, existingList, meta.mergeKey);
    delete patch[key];
  }
}

function mergeMap(
  original: JsonObject,
  patch: JsonObject,
  struct: StructSchema | undefined,
  options: MergeOptions,
): JsonObject {
  const directive = own(patch, DIRECTIVE);
  if (directive !== undefined) {
    if (directive === 'replace') {
      delete patch[DIRECTIVE];
      return patch;
    }
    if (directive === 'delete') return {};
    throw bad(`unknown patch type: ${String(directive)}`);
  }
  applyRetainKeys(original, patch, options);
  applyElementOrder(original, patch, struct, options);

  for (const patchKey of Object.keys(patch)) {
    const value = patch[patchKey];
    if (value === undefined) continue;
    let key = patchKey;
    const isDeleteList = patchKey.startsWith(DELETE_PREFIX);
    if (isDeleteList) {
      if (!options.mergeParallelList) {
        original[patchKey] = value;
        continue;
      }
      key = patchKey.slice(DELETE_PREFIX.length);
    }
    if (value === null) {
      delete original[key];
      if (options.ignoreUnmatchedNulls) continue;
    }
    const existing = own(original, key);
    if (existing === undefined || jsonKind(existing) !== jsonKind(value) || typeof existing !== 'object') {
      if (isDeleteList) continue;
      if (options.ignoreUnmatchedNulls) discardNulls(value);
      const cleaned = removeDirectives(value);
      if (cleaned === REMOVED) delete original[key];
      else setOwn(original, key, cleaned);
      continue;
    }
    const meta = lookup(struct, key, options.strict);
    if (Array.isArray(existing)) {
      setOwn(original, key, mergeList(existing, value as unknown[], meta, options, isDeleteList));
    } else if (existing !== null) {
      const merged =
        meta.strategy === 'replace'
          ? value
          : mergeMap(existing as JsonObject, value as JsonObject, meta.struct, options);
      setOwn(original, key, merged);
    }
  }
  return original;
}

/** Merges a list and returns the result; `original` is left as Go leaves it, for use as the server's order. */
function mergeList(
  original: unknown[],
  patch: unknown[],
  meta: FieldMeta,
  options: MergeOptions,
  isDeleteList: boolean,
): unknown[] {
  if (meta.strategy !== 'merge' && !isDeleteList) return patch;
  if (original.length === 0 && patch.length === 0) return original;
  const { mergeKey } = meta;
  if (!isMapList(original, patch)) {
    if (options.mergeParallelList && isDeleteList) return original.filter((item) => !patch.includes(item));
    const merged = deduplicate([...original, ...patch]);
    return normalizeOrder(merged, patch, original, '');
  }
  if (mergeKey === '')
    throw bad(`cannot merge lists without merge key for ${meta.struct?.name ?? 'unknown type'}`);

  // Go removes and appends in the array that `original` lives in, and later reads the server's order from that array.
  let length = original.length;
  const changes: JsonObject[] = [];
  let replace = false;
  for (const item of patch as JsonObject[]) {
    const directive = own(item, DIRECTIVE);
    if (directive === undefined) changes.push(item);
    else if (directive === 'delete') {
      const value = keyOf(item, mergeKey);
      for (let i = 0; i < length; ) {
        if (sameScalar(own(original[i], mergeKey), value)) original.copyWithin(i, i + 1, length--);
        else i++;
      }
    } else if (directive === 'replace') replace = true;
    else throw bad(`unknown patch type: ${String(directive)}`);
  }
  if (replace) return changes;
  const base = original.slice(0, length);
  const merged = [...base];
  for (const change of changes) {
    const value = keyOf(change, mergeKey);
    const at = merged.findIndex((existing) => sameScalar(own(existing, mergeKey), value));
    if (at >= 0) merged[at] = mergeMap(merged[at] as JsonObject, change, meta.struct, options);
    else {
      if (merged.length < original.length) original[merged.length] = change;
      merged.push(change);
    }
  }
  return normalizeOrder(merged, changes, base, mergeKey);
}

// ---------------------------------------------------------------------------------------------------------------

/** How to treat what the Go library stops at, see the top of this file. */
export interface StrategicMergeOptions {
  /** Schema of the object; taken from its `apiVersion` and `kind` by default. */
  struct?: StructSchema | undefined;
  /** Throw where the Go library returns an error. Off by default. */
  strict?: boolean;
}

/**
 * Builds the patch `kubectl apply` sends for a built-in object: what changed between `current` and `modified`, plus
 * deletions of fields that were in `original` (the last applied configuration) and are gone from `modified`.
 */
export function createThreeWayStrategicPatch(
  original: JsonObject,
  modified: JsonObject,
  current: JsonObject,
  { struct = structForObject(modified), strict = false }: StrategicMergeOptions = {},
): JsonObject {
  const shared = { setElementOrder: true, buildRetainKeys: false, strict };
  const changes = diffMaps(current, modified, struct, {
    ...shared,
    ignoreDeletions: true,
    ignoreChangesAndAdditions: false,
  });
  const deletions = diffMaps(original, modified, struct, {
    ...shared,
    ignoreDeletions: false,
    ignoreChangesAndAdditions: true,
  });
  return mergeMap(cloneJson(deletions), cloneJson(changes), struct, {
    mergeParallelList: false,
    ignoreUnmatchedNulls: false,
    strict,
  });
}

/** Builds the strategic merge patch that turns `original` into `modified`. */
export function createTwoWayStrategicPatch(
  original: JsonObject,
  modified: JsonObject,
  { struct = structForObject(modified), strict = false }: StrategicMergeOptions = {},
): JsonObject {
  return diffMaps(original, modified, struct, {
    setElementOrder: true,
    ignoreDeletions: false,
    ignoreChangesAndAdditions: false,
    buildRetainKeys: false,
    strict,
  });
}

/** Applies a strategic merge patch to a built-in object and returns the result. The arguments are not changed. */
export function applyStrategicPatch(
  object: JsonObject,
  patch: JsonObject,
  { struct = structForObject(object), strict = false }: StrategicMergeOptions = {},
): JsonObject {
  return mergeMap(cloneJson(object), cloneJson(patch), struct, {
    mergeParallelList: true,
    ignoreUnmatchedNulls: true,
    strict,
  });
}
