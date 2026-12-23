/**
 * Applies the patches that users send for applications, with the rules and errors of the Go library `json-patch`. It is
 * more lenient than RFC 6902: `replace` also adds, and `copy` takes `null` for a value that is missing.
 */
import { ArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import {
  cloneJson,
  equalJson,
  isObject,
  type JsonObject,
  own,
  setOwn,
  stringifyJson,
} from '../../json/index.ts';
import { applyMergePatch, unescapePointerToken } from '../../json/patch.ts';
import { parseUserJson } from '../../repo/json-text.ts';

/** Kubernetes does not store objects of this size. Without a limit, a few `copy` operations could fill the memory. */
const MAX_COPIED_BYTES = 10 * 1024 * 1024;

/** Kubernetes takes no larger requests and no more operations, so no useful patch has more. */
const MAX_PATCH_BYTES = 3 * 1024 * 1024;
const MAX_OPERATIONS = 10_000;

/** A change at the front of a list moves all the rest. Many of them in a long list would stop the server for seconds. */
const MAX_MOVED_ITEMS = 100_000_000;

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
const missing = (message: string): ArgoError => invalid(`${message}: missing value`);

type Container = JsonObject | unknown[];

const isContainer = (value: unknown): value is Container => Array.isArray(value) || isObject(value);

/** What Go calls the type of a JSON value. */
export const jsonTypeOf = (value: unknown): string => {
  if (Array.isArray(value)) return 'array';
  return typeof value === 'boolean' ? 'bool' : typeof value;
};

function parsePatch(text: string): unknown {
  if (Buffer.byteLength(text) > MAX_PATCH_BYTES)
    throw invalid(`the patch is larger than ${MAX_PATCH_BYTES} bytes`);
  return parseUserJson(text);
}

/** Nesting that is too deep for the stack is a mistake of the patch and not of the server. */
function withinStack<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof RangeError) throw invalid('exceeded max depth');
    throw error;
  }
}

/** Reads a patch in the form of RFC 6902. */
export function parseJsonPatch(text: string): JsonObject[] {
  const patch = parsePatch(text) ?? [];
  if (!Array.isArray(patch))
    throw invalid(`json: cannot unmarshal ${jsonTypeOf(patch)} into Go value of type jsonpatch.Patch`);
  if (patch.length > MAX_OPERATIONS)
    throw invalid(`The allowed maximum operations in a JSON patch is ${MAX_OPERATIONS}, got ${patch.length}`);
  return patch.map((operation: unknown, index) => {
    if (operation === null) return {};
    if (isObject(operation)) return operation;
    throw invalid(
      `json: cannot unmarshal ${jsonTypeOf(operation)} into Patch.${index} of type jsonpatch.Operation`,
    );
  });
}

/** Applies a merge patch in the form of RFC 7386 and returns the new document. */
export function mergePatch(document: JsonObject, text: string): unknown {
  let patch: unknown;
  try {
    patch = parsePatch(text);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', 'Invalid JSON Patch', { cause: error });
  }
  if (!isContainer(patch)) throw invalid('Invalid JSON Patch');
  return withinStack(() => applyMergePatch(document, patch));
}

/** Applies the operations of a patch and returns the new document. */
export function applyPatch(document: JsonObject, operations: readonly JsonObject[]): unknown {
  return withinStack(() => {
    const patched = new PatchedDocument(document);
    for (const operation of operations) patched.apply(operation);
    return patched.root;
  });
}

class PatchedDocument {
  root: Container;
  #copiedBytes = 0;
  #movedItems = 0;

  constructor(document: JsonObject) {
    this.root = cloneJson(document);
  }

  apply(operation: JsonObject): void {
    const { op } = operation;
    const value = cloneJson(own(operation, 'value') ?? null);
    if (op === 'add') this.#add(operation, value);
    else if (op === 'remove') this.#remove(operation);
    else if (op === 'replace') this.#replace(operation, value);
    else if (op === 'move') this.#move(operation);
    else if (op === 'copy') this.#copy(operation);
    else if (op === 'test') this.#test(operation, value);
    else throw invalid(`Unexpected kind: ${typeof op === 'string' ? op : 'unknown'}`);
  }

  #add(operation: JsonObject, value: unknown): void {
    const path = pathOf(operation, 'path', 'add operation failed to decode path');
    const at = this.#find(path, () => `add operation does not apply: doc is missing path: ${quote(path)}`);
    within(`error in add for path: '${path}'`, () => add(at, value));
  }

  #remove(operation: JsonObject): void {
    const path = pathOf(operation, 'path', 'remove operation failed to decode path');
    const at = this.#find(path, () => `remove operation does not apply: doc is missing path: ${quote(path)}`);
    within(`error in remove for path: '${path}'`, () => remove(at));
  }

  #replace(operation: JsonObject, value: unknown): void {
    const path = pathOf(operation, 'path', 'replace operation failed to decode path');
    if (path === '') {
      if (!isContainer(value)) throw invalid('replace operation value must be object or array: %!w(<nil>)');
      this.root = value;
      return;
    }
    const at = this.#find(path, () => `replace operation does not apply: doc is missing path: ${path}`);
    const { container, key } = at;
    if (!Array.isArray(container)) {
      setOwn(container, key, value);
      return;
    }
    try {
      container[existingIndex(container, key)] = value;
    } catch (error) {
      const message = `replace operation does not apply: doc is missing key: ${path}`;
      throw new ArgoError('INVALID_ARGUMENT', `${message}: missing value`, { cause: error });
    }
  }

  #move(operation: JsonObject): void {
    const from = pathOf(operation, 'from', 'move operation failed to decode from');
    const source = this.#find(from, () => `move operation does not apply: doc is missing from path: ${from}`);
    const value = within(`error in move for path: '${source.key}'`, () => {
      const found = read(source);
      remove(source);
      return found;
    });
    const path = pathOf(operation, 'path', 'move operation failed to decode path');
    const at = this.#find(
      path,
      () => `move operation does not apply: doc is missing destination path: ${path}`,
    );
    within(`error in move for path: '${path}'`, () => add(at, value));
  }

  #copy(operation: JsonObject): void {
    const from = pathOf(operation, 'from', 'copy operation failed to decode from');
    const source = this.#find(from, () => `copy operation does not apply: doc is missing from path: ${from}`);
    const value = within(`error in copy for from: '${from}'`, () => read(source));
    const path = pathOf(operation, 'path', 'copy operation failed to decode path');
    const at = this.#find(
      path,
      () => `copy operation does not apply: doc is missing destination path: ${path}`,
    );
    this.#copiedBytes += Buffer.byteLength(stringifyJson(value));
    if (this.#copiedBytes > MAX_COPIED_BYTES)
      throw invalid(
        `Unable to complete the copy, the accumulated size increase of copy is ${this.#copiedBytes}, exceeding the limit ${MAX_COPIED_BYTES}`,
      );
    within('error while adding value during copy', () => add(at, cloneJson(value)));
  }

  #test(operation: JsonObject, value: unknown): void {
    const path = pathOf(operation, 'path', 'test operation failed to decode path');
    let found: unknown = this.root;
    if (path !== '') {
      const at = this.#find(path, () => `test operation does not apply: is missing path: ${path}`);
      found = within(`error in test for path: '${path}'`, () => read(at));
    }
    if (!equalJson(found, value)) throw invalid(`testing value ${path} failed: test failed`);
  }

  /** The object or list that has the last part of a path. */
  #find(path: string, message: () => string): Place {
    const [first, ...tokens] = path.split('/');
    const last = tokens.pop();
    let container: unknown = this.root;
    for (const token of tokens) {
      if (!isContainer(container)) break;
      try {
        container = read({ container, key: unescapePointerToken(token) });
      } catch {
        container = undefined;
      }
    }
    if (first === undefined || last === undefined || !isContainer(container)) throw missing(message());
    if (Array.isArray(container)) this.#movedItems += container.length;
    if (this.#movedItems > MAX_MOVED_ITEMS) throw invalid('the patch changes too long lists too often');
    return { container, key: unescapePointerToken(last) };
  }
}

interface Place {
  readonly container: Container;
  readonly key: string;
}

function within<T>(context: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof ArgoError)) throw error;
    throw new ArgoError(error.code, `${context}: ${error.message}`, { cause: error });
  }
}

function pathOf(operation: JsonObject, name: 'path' | 'from', context: string): string {
  const path = own(operation, name);
  if (typeof path === 'string') return path;
  // The original does not say what is wrong with these.
  const isVague = context.startsWith('add') || context.startsWith('remove');
  if (isVague || (context.startsWith('copy') && name === 'path')) throw missing(context);
  if (path === undefined || path === null) {
    const what = name === 'path' ? 'operation missing path field' : 'operation, missing from field';
    throw missing(`${context}: ${what}`);
  }
  throw invalid(`${context}: json: cannot unmarshal ${jsonTypeOf(path)} into Go value of type string`);
}

/** A value, or `null` when the object does not have it. */
const read = ({ container, key }: Place): unknown =>
  (Array.isArray(container) ? container[existingIndex(container, key)] : own(container, key)) ?? null;

function add({ container, key }: Place, value: unknown): void {
  if (!Array.isArray(container)) setOwn(container, key, value);
  else if (key === '-') container.push(value);
  else {
    const index = within(`value was not a proper array index: '${key}'`, () => parseIndex(key));
    container.splice(checkedIndex(index, container.length + 1), 0, value);
  }
}

function remove({ container, key }: Place): void {
  if (Array.isArray(container)) container.splice(existingIndex(container, key), 1);
  else if (own(container, key) === undefined) throw missing(`Unable to remove nonexistent key: ${key}`);
  else delete container[key];
}

const existingIndex = (list: readonly unknown[], key: string): number =>
  checkedIndex(parseIndex(key), list.length);

function parseIndex(key: string): number {
  if (!/^[+-]?\d+$/.test(key)) throw invalid(`strconv.Atoi: parsing ${quote(key)}: invalid syntax`);
  const index = Number(key);
  if (Number.isSafeInteger(index)) return index;
  throw invalid(`strconv.Atoi: parsing ${quote(key)}: value out of range`);
}

/** Negative numbers count from the end. */
function checkedIndex(index: number, length: number): number {
  if (index >= length || index < -length)
    throw invalid(`Unable to access invalid index: ${index}: invalid index referenced`);
  return index < 0 ? index + length : index;
}
