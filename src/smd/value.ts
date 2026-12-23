/**
 * Comparison and printing of JSON values the way Go's structured-merge-diff does it.
 *
 * Integers beyond 2^53 are `bigint` (see `src/json`). A field whose value is `undefined` counts as missing.
 */
import { formatFloat, quote } from '../gotemplate/strconv.ts';
import { compareStrings, isObject, type JsonObject, own, sortedKeys } from '../json/index.ts';

type Numeric = number | bigint;

const isNumeric = (value: unknown): value is Numeric =>
  typeof value === 'number' || typeof value === 'bigint';

/** An integer and a float compare as floats, so a large integer equals the float it would be rounded to. */
function compareNumbers(a: Numeric, b: Numeric): number {
  if (typeof a !== typeof b) {
    const x = Number(a);
    const y = Number(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True for strings, numbers and booleans. */
export const isScalar = (value: unknown): boolean =>
  typeof value === 'string' || typeof value === 'boolean' || isNumeric(value);

/** The keys of a map that have a value. */
export function mapKeys(map: JsonObject): string[] {
  const keys = Object.keys(map);
  return keys.every((key) => map[key] !== undefined) ? keys : keys.filter((key) => map[key] !== undefined);
}

/** True when two JSON values are equal. */
export function equalValues(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isNumeric(a)) return isNumeric(b) && compareNumbers(a, b) === 0;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => equalValues(item, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = mapKeys(a);
  return (
    keys.length === mapKeys(b).length &&
    keys.every((key) => {
      const other = own(b, key);
      return other !== undefined && equalValues(a[key], other);
    })
  );
}

/** Numbers sort before strings, then booleans, lists, maps and null. */
function rank(value: unknown): number {
  if (isNumeric(value)) return 0;
  if (typeof value === 'string') return 1;
  if (typeof value === 'boolean') return 2;
  if (Array.isArray(value)) return 3;
  return isObject(value) ? 4 : 5;
}

/** Orders any two JSON values: negative, zero or positive. */
export function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string') return compareStrings(a, b);
  if (isNumeric(a) && isNumeric(b)) return compareNumbers(a, b);
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (Array.isArray(a) && Array.isArray(b)) return compareLists(a, b);
  if (isObject(a) && isObject(b)) return compareMaps(a, b);
  return rank(a) - rank(b);
}

function compareLists(a: readonly unknown[], b: readonly unknown[]): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const order = compareValues(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function compareMaps(a: JsonObject, b: JsonObject): number {
  const left = mapKeys(a);
  const right = mapKeys(b);
  const keys = [...new Set([...left, ...right])].sort(compareStrings);
  for (const [i, key] of keys.entries()) {
    // A map that ends here, with all fields equal so far, comes first.
    if (i === left.length) return -1;
    if (i === right.length) return 1;
    const x = own(a, key);
    const y = own(b, key);
    // The map that has the smaller key comes first.
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    const order = compareValues(x, y);
    if (order !== 0) return order;
  }
  return 0;
}

const numberText = (value: Numeric): string =>
  typeof value === 'bigint' || Number.isSafeInteger(value) ? String(value) : formatFloat(value, 'g', -1);

/** Prints a value the way field paths show it, for example `"nginx"` or `80`. */
export function valueText(value: unknown): string {
  if (isNumeric(value)) return numberText(value);
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(valueText).join(',')}]`;
  if (!isObject(value)) return 'null';
  return sortedKeys(value)
    .map((key) => `${key}=${valueText(value[key])}`)
    .join('');
}

/** Prints a value like Go's `%v`. */
export function goText(value: unknown): string {
  if (isNumeric(value)) return numberText(value);
  if (typeof value === 'string' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(goText).join(' ')}]`;
  if (!isObject(value)) return '<nil>';
  const items = sortedKeys(value).map((key) => `${key}:${goText(value[key])}`);
  return `map[${items.join(' ')}]`;
}

/** Prints a value like Go's `%#v`. */
export function goSyntax(value: unknown): string {
  if (isNumeric(value)) return numberText(value);
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[]interface {}{${value.map(goSyntax).join(', ')}}`;
  if (!isObject(value)) return 'interface {}(nil)';
  const items = sortedKeys(value).map((key) => `${quote(key)}:${goSyntax(value[key])}`);
  return `map[string]interface {}{${items.join(', ')}}`;
}

/** The Go type of a decoded JSON value, like `%T`. */
export function goType(value: unknown): string {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (isNumeric(value)) return typeof value === 'bigint' || Number.isInteger(value) ? 'int64' : 'float64';
  if (Array.isArray(value)) return '[]interface {}';
  return isObject(value) ? 'map[string]interface {}' : '<nil>';
}
