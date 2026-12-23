/** Conversion between JSON values and Lua values, as Argo CD does it before and after a script runs. */

import { setOwn } from '../json/index.ts';
import { chargeBytes, chargeSteps, LONG_STRING, LuaAbort } from './limits.ts';
import { fromLuaString, type LazySource, LuaTable, type LuaValue, toLuaString, typeName } from './value.ts';

/**
 * Converts a JSON value to Lua. Objects and arrays are converted when the script first looks at them, because most
 * scripts read only a small part of a resource. The value must not change while the script runs.
 */
export function toLua(value: unknown): LuaValue {
  switch (typeof value) {
    case 'string':
      return toLuaString(value);
    case 'number':
    case 'boolean':
      return value;
    case 'bigint':
      return Number(value);
    case 'object':
      return value === null
        ? undefined
        : LuaTable.lazy(Array.isArray(value) ? new ArraySource(value) : new ObjectSource(value));
    default:
      return undefined;
  }
}

class ArraySource implements LazySource {
  private readonly items: unknown[];

  constructor(items: unknown[]) {
    this.items = items;
  }

  /** Null items leave no hole: the following ones move up. */
  load({ array }: LuaTable): void {
    const { items } = this;
    chargeBytes(items.length * 32);
    chargeSteps(items.length);
    for (const item of items) {
      const value = toLua(item);
      if (value !== undefined) {
        array.push(value);
      }
    }
  }
}

class ObjectSource implements LazySource {
  private readonly object: object;

  constructor(object: object) {
    this.object = object;
  }

  load({ keys, values }: LuaTable): void {
    const { object } = this;
    const names = Object.keys(object);
    chargeBytes(names.length * 48);
    chargeSteps(names.length);
    for (const name of names) {
      const value = toLua((object as Record<string, unknown>)[name]);
      if (value !== undefined) {
        keys.push(toLuaString(name));
        values.push(value);
      }
    }
  }
}

/** A value that JSON cannot represent. */
export class EncodeError {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

/** Every level of nesting adds this to the message of an error, as in the original. */
const LEVEL_PREFIX = 'json: error calling MarshalJSON for type *json.jsonValue: ';
/** Deeper values are rejected to protect the native stack. */
const MAX_DEPTH = 1000;
const TWO_63 = 2 ** 63;

/**
 * Converts the result of a script to JSON. An empty table becomes an array. Throws an {@link EncodeError} for
 * functions, for tables that are neither an array nor an object, and for a table that occurs twice.
 */
export function fromLua(value: LuaValue): unknown {
  try {
    return encode(value, 1, new Set(), false);
  } catch (error) {
    if (!(error instanceof EncodeError)) {
      throw error;
    }
    // The original visits keys in sorted order, which decides which of several errors it reports.
    return encode(value, 1, new Set(), true);
  }
}

function fail(message: string, depth: number): never {
  throw new EncodeError(LEVEL_PREFIX.repeat(Math.min(depth, 32)) + message);
}

function encode(value: LuaValue, depth: number, visited: Set<LuaTable>, isSorted: boolean): unknown {
  switch (typeof value) {
    case 'string':
      chargeSteps(value.length >> 4);
      return fromLuaString(value);
    case 'number':
      return encodeNumber(value, depth);
    case 'boolean':
      return value;
    case 'undefined':
      return null;
    default:
      break;
  }
  if (!(value instanceof LuaTable)) {
    return fail(`cannot encode ${typeName(value)} to JSON`, depth);
  }
  if (visited.has(value)) {
    return fail('cannot encode recursively nested tables to JSON', depth);
  }
  if (depth > MAX_DEPTH) {
    throw new LuaAbort('result is nested too deeply');
  }
  visited.add(value);
  value.prepare();
  const first = value.nextPosition(-1);
  if (first < 0) {
    return [];
  }
  const kind = typeof value.keyAt(first);
  if (kind === 'number') {
    return encodeArray(value, first, depth, visited, isSorted);
  }
  if (kind !== 'string') {
    return fail('cannot encode mixed or invalid key types', depth);
  }
  return encodeObject(value, first, depth, visited, isSorted);
}

function encodeArray(
  table: LuaTable,
  first: number,
  depth: number,
  visited: Set<LuaTable>,
  isSorted: boolean,
): unknown[] {
  const items: LuaValue[] = [];
  for (let at = first; at >= 0; at = table.nextPosition(at)) {
    const key = table.keyAt(at);
    if (typeof key !== 'number') {
      return fail('cannot encode mixed or invalid key types', depth);
    }
    if (key !== items.length + 1) {
      return fail('cannot encode sparse array', depth);
    }
    items.push(table.valueAt(at));
  }
  chargeSteps(items.length);
  return items.map((item) => encode(item, depth + 1, visited, isSorted));
}

function encodeObject(
  table: LuaTable,
  first: number,
  depth: number,
  visited: Set<LuaTable>,
  isSorted: boolean,
): Record<string, unknown> {
  const entries: [string, LuaValue][] = [];
  for (let at = first; at >= 0; at = table.nextPosition(at)) {
    const key = table.keyAt(at);
    if (typeof key !== 'string') {
      return fail('cannot encode mixed or invalid key types', depth);
    }
    entries.push([key, table.valueAt(at)]);
  }
  chargeSteps(entries.length);
  if (isSorted) {
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const result: Record<string, unknown> = {};
  let longKeys = 0;
  for (const [key, item] of entries) {
    // See LuaTable.find: long keys may be compared with each other.
    longKeys += key.length >= LONG_STRING ? 1 : 0;
    chargeSteps((key.length >> 3) * (longKeys + 1));
    setOwn(result, fromLuaString(key), encode(item, depth + 1, visited, isSorted));
  }
  return result;
}

function encodeNumber(value: number, depth: number): number | bigint {
  if (!Number.isFinite(value)) {
    const text = Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
    return fail(`json: unsupported value: ${text}`, depth);
  }
  if (Number.isInteger(value) && !Number.isSafeInteger(value) && Math.abs(value) < TWO_63) {
    // Go writes the shortest digits that identify the number and reads them back as a 64-bit integer.
    return BigInt(String(value));
  }
  return value === 0 ? 0 : value;
}
