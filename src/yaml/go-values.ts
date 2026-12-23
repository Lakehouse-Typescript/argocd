/**
 * YAML values with their Go types. JSON has fewer types, so these are only needed for documents that cannot be
 * converted as they are read: for example, the number 1 and the text "1" are different keys of the same mapping.
 */
import { ArgoError } from '../errors.ts';
import { formatFloat, MAX_INT64, quote } from '../gotemplate/strconv.ts';
import { compareText, fromCaller } from '../gotemplate/text.ts';
import { isObject, type JsonObject, setOwn, sortedKeys } from '../json/index.ts';
import { formatFloatKey } from './scalars.ts';

/** A `float64`. Integers are plain numbers, or bigints when they are large. */
export class GoFloat {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }
}

/** A `map[interface{}]interface{}`. */
export class GoMap {
  private readonly entries = new Map<string, [key: unknown, value: unknown]>();

  /** Sets a value. The key may not be a collection. */
  set(key: unknown, value: unknown): void {
    const id = key instanceof GoFloat ? key.value : key;
    // NaN is not equal to itself, so each one is another key.
    this.entries.set(`${typeOf(key)} ${id} ${Number.isNaN(id) ? this.entries.size : ''}`, [key, value]);
  }

  /** Copies everything from another map. */
  merge(other: GoMap): void {
    for (const [key, value] of other.entries.values()) this.set(key, value);
  }

  /** All entries as Go prints them: grouped by the type of the key, and sorted. */
  sorted(): [key: unknown, value: unknown][] {
    return [...this.entries.values()].sort(
      ([a], [b]) => KEY_TYPES.indexOf(typeOf(a)) - KEY_TYPES.indexOf(typeOf(b)) || compareKeys(a, b),
    );
  }
}

/** Go sorts by the address of the type. This is the order in the binaries of Argo CD. */
const KEY_TYPES = ['%!s(<nil>)', 'string', 'uint64', 'int', 'float64', 'bool'];

function typeOf(key: unknown): string {
  if (key === null) return '%!s(<nil>)';
  if (key instanceof GoFloat) return 'float64';
  if (typeof key === 'boolean') return 'bool';
  if (typeof key === 'bigint') return key > MAX_INT64 ? 'uint64' : 'int';
  return typeof key === 'number' ? 'int' : 'string';
}

function compareKeys(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
  if (a instanceof GoFloat && b instanceof GoFloat) {
    // NaN comes first.
    return Number(Number.isNaN(b.value)) - Number(Number.isNaN(a.value)) || a.value - b.value || 0;
  }
  return Number(a) - Number(b);
}

/** Converts to a JSON value like `sigs.k8s.io/yaml`. Throws when a key or number has no form in JSON. */
export function toJsonValue(value: unknown): unknown {
  const json = convert(value);
  const infinite = findNonFinite(json);
  if (infinite === undefined) return json;
  throw new ArgoError('YAML_INVALID', `json: unsupported value: ${formatFloat(infinite, 'g', -1)}`);
}

function convert(value: unknown): unknown {
  if (typeof value === 'string') return fromCaller(value);
  if (value instanceof GoFloat) return value.value;
  if (Array.isArray(value)) return value.map(convert);
  if (!(value instanceof GoMap)) return value;
  const object: JsonObject = {};
  for (const [key, item] of value.sorted()) {
    setOwn(object, keyText(key) ?? failOnKey(key, item), convert(item));
  }
  return object;
}

/** The text of a key in JSON. `undefined` for the types that `sigs.k8s.io/yaml` does not support. */
function keyText(key: unknown): string | undefined {
  if (key instanceof GoFloat) return formatFloatKey(key.value);
  if (key === null || (typeof key === 'bigint' && key > MAX_INT64)) return undefined;
  return fromCaller(String(key));
}

function failOnKey(key: unknown, value: unknown): never {
  const [shownKey, shownValue] = [key, value].map((item) => (item === null ? '<nil>' : goSyntax(item)));
  throw new ArgoError(
    'YAML_INVALID',
    `unsupported map key of type: ${typeOf(key)}, key: ${shownKey}, value: ${shownValue}`,
  );
}

/** The first number without a JSON form, in the order in which Go writes JSON. */
function findNonFinite(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : value;
  const items = Array.isArray(value)
    ? value
    : isObject(value)
      ? sortedKeys(value).map((key) => value[key])
      : [];
  for (const item of items) {
    const found = findNonFinite(item);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What Go prints for `%#v`. */
export function goSyntax(value: unknown): string {
  if (value === null) return 'interface {}(nil)';
  if (typeof value === 'string') return quote(value);
  if (value instanceof GoFloat) return formatFloat(value.value, 'g', -1);
  if (typeof value === 'bigint' && value > MAX_INT64) return `0x${value.toString(16)}`;
  if (Array.isArray(value)) {
    return `[]interface {}{${value.map(goSyntax).join(', ')}}`;
  }
  if (!(value instanceof GoMap)) return String(value);
  const entries = value.sorted().map(([key, item]) => `${goSyntax(key)}:${goSyntax(item)}`);
  return `map[interface {}]interface {}{${entries.join(', ')}}`;
}
