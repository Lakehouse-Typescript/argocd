/**
 * JSON helpers that keep 64-bit integers exact and serialise exactly like Go's `encoding/json`.
 *
 * Kubernetes numbers are int64 or float64. JavaScript numbers lose integers beyond 2^53, so those are held as
 * `bigint`; everything else stays a plain JSON value.
 */

/** A JSON object with arbitrary fields. */
export type JsonObject = { [key: string]: unknown };

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
// Only unquoted integer tokens need a reviver. Large string IDs and timestamps are common in manifests.
const LONG_INTEGER = /(?:^|[\s[,:])-?\d{16}/;

type ReviverContext = { source?: string };

/** Parses JSON. Integers beyond 2^53 become `bigint` instead of being rounded. */
export function parseJson(text: string): unknown {
  if (!LONG_INTEGER.test(text)) return JSON.parse(text);
  const reviver = (_key: string, value: unknown, context?: ReviverContext): unknown => {
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value;
    const source = context?.source;
    return source !== undefined && /^-?\d+$/.test(source) ? BigInt(source) : value;
  };
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

/** Parses JSON and requires an object at the top level. */
export function parseJsonObject(text: string): JsonObject {
  const value = parseJson(text);
  if (!isObject(value)) throw new SyntaxError('expected a JSON object');
  return value;
}

/** Narrows a bigint to a number when that is exact. */
export function toExactNumber(value: bigint): number | bigint {
  return value <= MAX_SAFE && value >= -MAX_SAFE ? Number(value) : value;
}

const NEEDS_GO_ESCAPE = /[<>&\u2028\u2029]/g;
const goEscape = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

function quoteGo(text: string): string {
  const quoted = JSON.stringify(text);
  NEEDS_GO_ESCAPE.lastIndex = 0;
  return NEEDS_GO_ESCAPE.test(quoted) ? quoted.replace(NEEDS_GO_ESCAPE, goEscape) : quoted;
}

/** Orders strings by code point, which is how Go orders UTF-8 strings. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    // Surrogates sort after the rest of the basic plane in UTF-8.
    if (x >= 0xd800 && y >= 0xd800) {
      if (x >= 0xe000) x -= 0x800;
      else x += 0x2000;
      if (y >= 0xe000) y -= 0x800;
      else y += 0x2000;
    }
    return x - y;
  }
  return a.length - b.length;
}

const PLAIN_KEY = /^[\x20-\x7e]*$/;

/** The object's keys in Go map order (sorted). */
export function sortedKeys(object: object): string[] {
  const keys = Object.keys(object);
  if (keys.length < 2) return keys;
  return keys.every((key) => PLAIN_KEY.test(key)) ? keys.sort() : keys.sort(compareStrings);
}

/**
 * Serialises a value like Go's `json.Marshal` does for maps: sorted keys, HTML characters escaped, no spaces.
 * `undefined` fields are left out.
 */
export function stringifyJson(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return quoteGo(value);
    case 'number':
      return Number.isFinite(value) ? formatNumber(value) : 'null';
    case 'bigint':
      return value.toString();
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object':
      break;
    default:
      return 'null';
  }
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    let out = '[';
    for (let i = 0; i < value.length; i++) out += (i === 0 ? '' : ',') + stringifyJson(value[i]);
    return `${out}]`;
  }
  let out = '{';
  let first = true;
  for (const key of sortedKeys(value)) {
    const item = (value as JsonObject)[key];
    if (item === undefined) continue;
    out += `${(first ? '' : ',') + quoteGo(key)}:${stringifyJson(item)}`;
    first = false;
  }
  return `${out}}`;
}

function formatNumber(value: number): string {
  if (Object.is(value, -0)) return '-0';
  const text = String(value);
  // Go pads a one-digit negative exponent never, but writes e+21 like JavaScript does; only e-7 style differs.
  return text;
}

/** Serialises with two-space indentation and sorted keys, like Go's `json.MarshalIndent(v, "", "  ")`. */
export function stringifyJsonIndented(value: unknown, indent = '  ', prefix = ''): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const inner = prefix + indent;
    return `[\n${value.map((item) => inner + stringifyJsonIndented(item, indent, inner)).join(',\n')}\n${prefix}]`;
  }
  if (isObject(value)) {
    const inner = prefix + indent;
    const lines: string[] = [];
    for (const key of sortedKeys(value)) {
      const item = value[key];
      if (item !== undefined) {
        lines.push(`${inner + quoteGo(key)}: ${stringifyJsonIndented(item, indent, inner)}`);
      }
    }
    return lines.length === 0 ? '{}' : `{\n${lines.join(',\n')}\n${prefix}}`;
  }
  return stringifyJson(value);
}

/** True for JSON objects: not null, not an array. */
export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads an own property; inherited names such as `constructor` are never found. */
export function own(object: unknown, key: string): unknown {
  return isObject(object) && Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Sets a property, also when the key is `__proto__`. */
export function setOwn(object: JsonObject, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    object[key] = value;
  }
}

/** Reads a nested value by path; `undefined` when a step is missing. */
export function getPath(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (typeof step === 'number') current = Array.isArray(current) ? current[step] : undefined;
    else current = own(current, step);
    if (current === undefined) return undefined;
  }
  return current;
}

/** Reads a nested string; `''` when it is missing or not a string. */
export function getString(value: unknown, ...path: (string | number)[]): string {
  const found = getPath(value, ...path);
  return typeof found === 'string' ? found : '';
}

/** Reads a nested number; `undefined` when it is missing or not numeric. */
export function getNumber(value: unknown, ...path: (string | number)[]): number | undefined {
  const found = getPath(value, ...path);
  if (typeof found === 'number') return found;
  return typeof found === 'bigint' ? Number(found) : undefined;
}

/** Reads a nested array; an empty array when it is missing or not an array. */
export function getArray(value: unknown, ...path: (string | number)[]): unknown[] {
  const found = getPath(value, ...path);
  return Array.isArray(found) ? found : [];
}

/** Reads a nested object; `undefined` when it is missing or not an object. */
export function getObject(value: unknown, ...path: (string | number)[]): JsonObject | undefined {
  const found = getPath(value, ...path);
  return isObject(found) ? found : undefined;
}

/** Sets a nested value in place, creating the objects on the way. */
export function setPath(target: JsonObject, path: readonly string[], value: unknown): void {
  let current = target;
  for (let i = 0; i < path.length - 1; i++) {
    const step = path[i]!;
    let next = own(current, step);
    if (!isObject(next)) {
      next = {};
      setOwn(current, step, next);
    }
    current = next as JsonObject;
  }
  setOwn(current, path[path.length - 1]!, value);
}

/** Deletes a nested value in place. Returns true when something was deleted. */
export function deletePath(target: JsonObject, ...path: string[]): boolean {
  const parent = path.length === 1 ? target : getObject(target, ...path.slice(0, -1));
  const last = path[path.length - 1]!;
  return parent !== undefined && Object.hasOwn(parent, last) && delete parent[last];
}

/** Copies a JSON value. */
export function cloneJson<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) copy[i] = cloneJson(value[i]);
    return copy as T;
  }
  const copy: JsonObject = {};
  for (const key of Object.keys(value)) {
    const item = cloneJson((value as JsonObject)[key]);
    if (key === '__proto__') setOwn(copy, key, item);
    else copy[key] = item;
  }
  return copy as T;
}

/** Structural equality of JSON values. `undefined` fields count as missing. */
export function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return (
      (typeof a === 'bigint' && typeof b === 'number' && Number.isInteger(b) && a === BigInt(b)) ||
      (typeof b === 'bigint' && typeof a === 'number' && Number.isInteger(a) && b === BigInt(a))
    );
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equalJson(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  let size = 0;
  for (const key of Object.keys(a)) {
    const value = (a as JsonObject)[key];
    if (value === undefined) continue;
    size++;
    if (!Object.hasOwn(b, key) || !equalJson(value, (b as JsonObject)[key])) return false;
  }
  for (const key of Object.keys(b)) if ((b as JsonObject)[key] !== undefined) size--;
  return size === 0;
}

/** A copy without the fields that Go leaves out with `omitempty`: false, 0, empty texts and lists, and missing ones. */
export function withoutEmpty<T extends object>(object: { [K in keyof T]?: T[K] | undefined }): Partial<T> {
  const isEmpty = (value: unknown): boolean => !value || (Array.isArray(value) && value.length === 0);
  return Object.fromEntries(Object.entries(object).filter(([, value]) => !isEmpty(value))) as Partial<T>;
}

/** Adds line breaks and two spaces for each level to JSON, like Go's `json.Indent`, and changes nothing else. */
export function indentJson(json: string): string {
  let depth = 0;
  const line = (): string => `\n${'  '.repeat(depth)}`;
  return json.replace(/"(?:[^"\\]|\\.)*"|\{\}|\[\]|[{}[\],:]/gs, (token) => {
    if (token === '{' || token === '[') {
      depth++;
      return token + line();
    }
    if (token === '}' || token === ']') {
      depth--;
      return line() + token;
    }
    if (token === ',') return token + line();
    return token === ':' ? ': ' : token;
  });
}
