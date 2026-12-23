/** `json.MarshalIndent` of Go, for `toJSON`. */
import { compareStrings } from '../jq/values.ts';
import type { Budget } from './budget.ts';
import { GoDuration, GoLocation, GoTime } from './time.ts';
import {
  entriesOf,
  GoMap,
  GoNumber,
  isFunction,
  isMap,
  isNil,
  itemsOf,
  toInteger,
  typeName,
} from './values.ts';

const ESCAPES = /[<>&\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const quoteJson = (text: string): string =>
  // JSON.stringify escapes lone surrogates, which Go replaces.
  JSON.stringify(text.replace(ESCAPES, (c) => (c >= '\ud800' ? '\ufffd' : c))).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

/** Encodes a value with an indentation of two spaces. Throws an `Error` for what JSON cannot express. */
export function encodeJson(value: unknown, budget: Budget, indent = ''): string {
  budget.stepText(typeof value === 'string' ? value.length : indent.length);
  if (isNil(value)) return 'null';
  if (typeof value === 'string') return quoteJson(value);
  if (typeof value === 'number') return encodeNumber(value);
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof GoNumber) return String(value.value);
  if (value instanceof GoTime) return quoteJson(encodeTime(value));
  if (value instanceof GoDuration) return String(value.nanoseconds);
  if (value instanceof GoLocation) return '{}';
  if (value instanceof Uint8Array) return `"${Buffer.from(value).toString('base64')}"`;
  const inner = `${indent}  `;
  const enclose = (open: string, parts: string[], close: string): string =>
    parts.length === 0 ? open + close : `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${indent}${close}`;
  const items = itemsOf(value);
  if (items !== undefined) {
    return enclose(
      '[',
      items.map((item) => encodeJson(item, budget, inner)),
      ']',
    );
  }
  if (isFunction(value)) throw new Error(`json: unsupported type: ${typeName(value)}`);
  if (!isMap(value)) return '{}';
  let entries = entriesOf(value).map(([key, item]) => [memberName(key), item] as const);
  if (value instanceof GoMap && !value.hasStringKeys) {
    entries = entries.sort(([a], [b]) => compareStrings(a, b));
  }
  const parts = entries.map(([name, item]) => `${quoteJson(name)}: ${encodeJson(item, budget, inner)}`);
  return enclose('{', parts, '}');
}

/** The text of a map key: a string, a time or an integer. */
function memberName(key: unknown): string {
  if (typeof key === 'string') return key;
  if (key instanceof GoTime) return encodeTime(key);
  if (key instanceof GoDuration) return String(key.nanoseconds);
  if (toInteger(key) !== undefined || key instanceof GoNumber) {
    if (typeName(key) !== 'float64') return String(key instanceof GoNumber ? key.value : key);
  }
  throw new Error('json: unsupported value: jsontext: object member name must be a string');
}

function encodeTime(time: GoTime): string {
  const year = time.Year();
  if (year >= 0 && year <= 9999) return time.toJSON();
  throw new Error('json: error calling MarshalJSON for type *time.Time: year outside of range [0,9999]');
}

function encodeNumber(value: number): string {
  if (!Number.isFinite(value)) {
    const name = Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
    throw new Error(`json: unsupported value: ${name}`);
  }
  return Object.is(value, -0) ? '-0' : String(value);
}
