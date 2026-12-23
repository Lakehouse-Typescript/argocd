/** RFC 6901 pointers, RFC 6902 patches and RFC 7386 merge patches. */
import { ArgoError } from '../errors.ts';
import { cloneJson, equalJson, isObject, type JsonObject, own, setOwn } from './index.ts';

/** Splits a JSON pointer into unescaped reference tokens. */
export function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) {
    throw new ArgoError('INVALID_ARGUMENT', `invalid JSON pointer "${pointer}": it must start with "/"`);
  }
  return pointer.slice(1).split('/').map(unescapePointerToken);
}

/** Reads one reference token of a JSON pointer. */
export function unescapePointerToken(token: string): string {
  return token.replaceAll('~1', '/').replaceAll('~0', '~');
}

/** Escapes one reference token for use in a JSON pointer. */
export function escapePointerToken(token: string): string {
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** One RFC 6902 operation. */
export type JsonPatchOperation =
  | { op: 'add' | 'replace' | 'test'; path: string; value?: unknown }
  | { op: 'remove'; path: string }
  | { op: 'move' | 'copy'; from: string; path: string };

function arrayIndex(array: unknown[], token: string, allowEnd: boolean): number {
  if (token === '-' && allowEnd) return array.length;
  let index = /^-?(0|[1-9]\d*)$/.test(token) ? Number(token) : Number.NaN;
  // Like evanphx/json-patch, a negative index counts from the end.
  if (index < 0) index += allowEnd ? array.length + 1 : array.length;
  if (!(index >= 0 && index < array.length + (allowEnd ? 1 : 0))) {
    throw new ArgoError('INVALID_ARGUMENT', `Unable to access invalid index: ${token}`);
  }
  return index;
}

function child(container: unknown, token: string, pointer: string): unknown {
  if (Array.isArray(container)) return container[arrayIndex(container, token, false)];
  const value = own(container, token);
  if (value === undefined) {
    throw new ArgoError('INVALID_ARGUMENT', `Unable to access path "${pointer}": missing "${token}"`);
  }
  return value;
}

/** Applies an RFC 6902 patch and returns the new document. */
export function applyJsonPatch(document: unknown, operations: readonly JsonPatchOperation[]): unknown {
  let root = cloneJson(document);

  const locate = (pointer: string): { parent: unknown; token: string } | undefined => {
    const tokens = parsePointer(pointer);
    if (tokens.length === 0) return undefined;
    let parent: unknown = root;
    for (const token of tokens.slice(0, -1)) parent = child(parent, token, pointer);
    return { parent, token: tokens[tokens.length - 1]! };
  };
  const read = (pointer: string): unknown => {
    const at = locate(pointer);
    return at ? child(at.parent, at.token, pointer) : root;
  };
  const add = (pointer: string, value: unknown): void => {
    const at = locate(pointer);
    if (!at) root = value;
    else if (Array.isArray(at.parent)) at.parent.splice(arrayIndex(at.parent, at.token, true), 0, value);
    else if (isObject(at.parent)) setOwn(at.parent, at.token, value);
    else throw new ArgoError('INVALID_ARGUMENT', `Unable to add at path "${pointer}"`);
  };
  const remove = (pointer: string): void => {
    const at = locate(pointer);
    if (!at) root = null;
    else if (Array.isArray(at.parent)) at.parent.splice(arrayIndex(at.parent, at.token, false), 1);
    else {
      child(at.parent, at.token, pointer);
      delete (at.parent as JsonObject)[at.token];
    }
  };

  for (const operation of operations) {
    switch (operation.op) {
      case 'add':
        add(operation.path, cloneJson(operation.value ?? null));
        break;
      case 'remove':
        remove(operation.path);
        break;
      case 'replace': {
        const at = locate(operation.path);
        const value = cloneJson(operation.value ?? null);
        if (!at) {
          root = value;
          break;
        }
        child(at.parent, at.token, operation.path);
        if (Array.isArray(at.parent)) at.parent[arrayIndex(at.parent, at.token, false)] = value;
        else setOwn(at.parent as JsonObject, at.token, value);
        break;
      }
      case 'move': {
        const value = read(operation.from);
        remove(operation.from);
        add(operation.path, value);
        break;
      }
      case 'copy':
        add(operation.path, cloneJson(read(operation.from)));
        break;
      case 'test':
        if (!equalJson(read(operation.path), operation.value ?? null)) {
          throw new ArgoError('FAILED_PRECONDITION', `Testing value ${operation.path} failed`);
        }
        break;
      default:
        throw new ArgoError('INVALID_ARGUMENT', `Unexpected kind: ${(operation as { op: string }).op}`);
    }
  }
  return root;
}

/**
 * Applies an RFC 7386 merge patch and returns the new document. Like in Go's json-patch, a list replaces a list
 * together with the objects in it, but those objects lose their null fields.
 */
export function applyMergePatch(document: unknown, patch: unknown): unknown {
  if (!isObject(document)) return withoutNulls(patch);
  if (!isObject(patch)) return cloneJson(patch);
  const result: JsonObject = { ...document };
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value === null) delete result[key];
    else if (value !== undefined) setOwn(result, key, applyMergePatch(own(result, key), value));
  }
  return result;
}

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!isObject(value)) return value;
  const result: JsonObject = {};
  for (const key of Object.keys(value))
    if (value[key] !== null) setOwn(result, key, withoutNulls(value[key]));
  return result;
}

/** Builds the RFC 7386 merge patch that turns `original` into `modified`. */
export function createMergePatch(original: unknown, modified: unknown): JsonObject {
  const patch: JsonObject = {};
  const before = isObject(original) ? original : {};
  const after = isObject(modified) ? modified : {};
  for (const key of Object.keys(after)) {
    const next = after[key];
    if (next === undefined) continue;
    const previous = own(before, key);
    if (previous === undefined) setOwn(patch, key, next);
    else if (isObject(previous) && isObject(next)) {
      const nested = createMergePatch(previous, next);
      if (Object.keys(nested).length > 0) setOwn(patch, key, nested);
    } else if (!equalJson(previous, next)) setOwn(patch, key, next);
  }
  for (const key of Object.keys(before)) {
    if (before[key] !== undefined && own(after, key) === undefined) setOwn(patch, key, null);
  }
  return patch;
}

function keepOrDeleteNull(patch: JsonObject, keepNulls: boolean): JsonObject {
  const result: JsonObject = {};
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (isObject(value)) {
      const nested = keepOrDeleteNull(value, keepNulls);
      if (Object.keys(nested).length > 0 || (!keepNulls && Object.keys(value).length === 0)) {
        setOwn(result, key, nested);
      }
    } else if ((value === null) === keepNulls) setOwn(result, key, value);
  }
  return result;
}

/**
 * The JSON merge patch `kubectl apply` sends for custom resources: additions and changes come from
 * `current` → `modified`, deletions from `original` → `modified`.
 */
export function createThreeWayMergePatch(original: unknown, modified: unknown, current: unknown): JsonObject {
  const additions = keepOrDeleteNull(createMergePatch(current ?? {}, modified), false);
  const deletions = keepOrDeleteNull(createMergePatch(original ?? {}, modified), true);
  return applyMergePatch(deletions, additions) as JsonObject;
}
