/**
 * Reads and writes Applications and ApplicationSets like the Go structs of the original.
 *
 * Inside this module objects are compact: a field that has the zero value of its Go type is missing, unless it is a
 * pointer. Two compact objects are equal exactly when `equality.Semantic.DeepEqual` says so in Go.
 */
import type {
  Application,
  ApplicationSet,
  ApplicationSetGenerator,
  MatrixGenerator,
  MergeGenerator,
} from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { Location, parseTime, RFC3339, TimeError } from '../gotemplate/time.ts';
import { equalJson, isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { formatTimestamp } from '../settings/time.ts';
import { STRUCTS } from './schema-data.ts';

/** The Go types that {@link decode} and the other functions know. */
export interface GoStructs {
  Application: Application;
  ApplicationSet: ApplicationSet;
  ApplicationSetGenerator: ApplicationSetGenerator;
  ApplicationSetTemplate: NonNullable<MatrixGenerator['template']>;
  NestedMatrixGenerator: MatrixGenerator;
  NestedMergeGenerator: MergeGenerator;
}

type GoType =
  | {
      readonly kind: 'string' | 'bool' | 'int64' | 'int' | 'time' | 'intOrString' | 'raw';
      readonly name: string;
    }
  | { readonly kind: 'pointer'; readonly of: GoType }
  | { readonly kind: 'list' | 'map'; readonly name: string; readonly of: GoType }
  | { readonly kind: 'struct'; readonly name: string };

interface Field {
  readonly name: string;
  readonly type: GoType;
  /** Go writes the field even when it has the zero value. */
  readonly isAlwaysWritten: boolean;
}

interface Struct {
  readonly fields: ReadonlyMap<string, Field>;
  /** Go also accepts field names in another case. */
  readonly byLowerCase: ReadonlyMap<string, Field>;
}

const structs = new Map<string, Struct>();

function structOf(name: string): Struct {
  const known = structs.get(name);
  if (known) return known;
  const fields = (STRUCTS[name] ?? []).map(parseField);
  const struct = {
    fields: new Map(fields.map((field) => [field.name, field])),
    byLowerCase: new Map(fields.map((field) => [field.name.toLowerCase(), field])),
  };
  structs.set(name, struct);
  return struct;
}

function parseField(text: string): Field {
  const [label = '', expression = ''] = text.split(' ', 2);
  const type = parseType(expression);
  // `omitempty` has no effect on structs.
  const isAlwaysWritten = label.endsWith('!') || (type.kind === 'struct' && !label.endsWith('?'));
  return { name: label.replace(/[!?]$/, ''), type, isAlwaysWritten };
}

function parseType(expression: string): GoType {
  if (expression.startsWith('*')) return { kind: 'pointer', of: parseType(expression.slice(1)) };
  const [, given, container, element = ''] = /^(?:<([^>]*)>)?(\[\]|\{\})(.*)$/.exec(expression) ?? [];
  if (container !== undefined) {
    const of = parseType(element);
    const name = given ?? `${container === '[]' ? container : 'map[string]'}${goName(of)}`;
    return { kind: container === '[]' ? 'list' : 'map', name, of };
  }
  if (expression.startsWith('@')) return { kind: 'struct', name: expression.slice(1) };
  const [kind = '', name = kind] = expression.split(':', 2);
  return { kind, name } as GoType;
}

const rootType = (name: keyof GoStructs): GoType => ({ kind: 'struct', name: `v1alpha1.${name}` });

/** The type as Go prints it. */
function goName(type: GoType): string {
  switch (type.kind) {
    case 'pointer':
      return goName(type.of);
    default:
      return type.name;
  }
}

/** True for a value that Go's `omitempty` leaves out, and structs in which every field is like that. */
function isZero(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === 0 || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isObject(value) && Object.keys(value).length === 0;
}

/** What Go puts into a list or a map for `null`. */
function zeroOf(type: GoType): unknown {
  switch (type.kind) {
    case 'string':
      return '';
    case 'bool':
      return false;
    case 'int64':
    case 'int':
    case 'intOrString':
      return 0;
    case 'struct':
      return {};
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Decoding

/** Types that decode themselves; the messages of Go name these types then, and no field. */
const SELF_DECODED: Partial<Record<GoType['kind'], string>> = { time: 'string', intOrString: 'int32' };

const mismatch = (value: unknown, type: GoType, root: string, path: readonly string[]): ArgoError => {
  const literal = /^int/.test(type.kind) && typeof value === 'number' ? ` ${value}` : '';
  const target = SELF_DECODED[type.kind];
  const field = path.join('.');
  let place = /(?:^|\.)\d+$/.test(field) ? `${root}.${field}` : `Go struct field ${root}.${field}`;
  if (target !== undefined || field === '') place = 'Go value';
  return new ArgoError(
    'INVALID_ARGUMENT',
    `json: cannot unmarshal ${jsonType(value)}${literal} into ${place} of type ${target ?? goName(type)}`,
  );
};

function jsonType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'bigint' ? 'number' : typeof value;
}

/**
 * Reads a JSON value as the Go struct of that name, in compact form. Fields that the struct does not have are
 * dropped. Throws INVALID_ARGUMENT with the message of Go's decoder when a value has the wrong type.
 */
export function decode<K extends keyof GoStructs>(value: unknown, name: K): GoStructs[K] {
  return read(value, rootType(name), name, []) as GoStructs[K];
}

function read(value: unknown, type: GoType, root: string, path: readonly string[]): unknown {
  switch (type.kind) {
    case 'raw':
      return value;
    case 'pointer':
      return read(value, type.of, root, path);
    case 'list':
      if (!Array.isArray(value)) break;
      return value.map((item, index) =>
        item === null ? zeroOf(type.of) : read(item, type.of, root, [...path, String(index)]),
      );
    case 'map':
      if (!isObject(value)) break;
      return readMap(value, type.of, root, path);
    case 'struct':
      if (!isObject(value)) break;
      return readStruct(value, type.name, root, path);
    case 'string':
      if (typeof value === 'string') return value;
      break;
    case 'bool':
      if (typeof value === 'boolean') return value;
      break;
    case 'intOrString':
      if (typeof value === 'string' || (Number(value) | 0) === value) return value;
      break;
    case 'time':
      if (typeof value === 'string') return normalizedTime(value);
      break;
    default:
      if (Number.isInteger(value) || typeof value === 'bigint') return value;
  }
  throw mismatch(value, type, root, path);
}

function readMap(value: JsonObject, of: GoType, root: string, path: readonly string[]): JsonObject {
  const result: JsonObject = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) continue;
    setOwn(result, key, item === null ? zeroOf(of) : read(item, of, root, [...path, key]));
  }
  return result;
}

function readStruct(value: JsonObject, name: string, root: string, path: readonly string[]): JsonObject {
  const { fields, byLowerCase } = structOf(name);
  const found = new Map<string, unknown>();
  for (const key of Object.keys(value)) {
    const field = fields.get(key) ?? byLowerCase.get(key.toLowerCase());
    const item = value[key];
    if (field === undefined || item === undefined || item === null) continue;
    const result = read(item, field.type, root, [...path, key]);
    if (field.type.kind === 'pointer' || !isZero(result)) found.set(field.name, result);
    else found.delete(field.name);
  }
  const result: JsonObject = {};
  // In the order of the struct, in which Go visits the fields.
  for (const field of fields.keys()) if (found.has(field)) result[field] = found.get(field);
  return result;
}

/** The time as Kubernetes writes it: in UTC, without fractions of a second. */
function normalizedTime(text: string): string {
  try {
    return formatTimestamp(new Date(Number(parseTime(RFC3339, text, Location.utc).unix) * 1000));
  } catch (error) {
    if (!(error instanceof TimeError)) throw error;
    throw new ArgoError('INVALID_ARGUMENT', error.message, { cause: error });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Encoding

/** Adds the empty fields that Go always writes, so that the object looks the same as one from the original. */
export function encode<K extends keyof GoStructs>(value: GoStructs[K], name: K): GoStructs[K] {
  return write(value, rootType(name)) as GoStructs[K];
}

function write(value: unknown, type: GoType): unknown {
  switch (type.kind) {
    case 'pointer':
      return value === null ? null : write(value, type.of);
    case 'list':
      return Array.isArray(value) ? value.map((item) => write(item, type.of)) : value;
    case 'struct':
      return writeStruct(isObject(value) ? value : {}, type.name);
    default:
      return value;
  }
}

function writeStruct(value: JsonObject, name: string): JsonObject {
  const result: JsonObject = {};
  for (const field of structOf(name).fields.values()) {
    const item = own(value, field.name);
    if (item !== undefined && item !== null && (field.type.kind === 'pointer' || !isZero(item)))
      result[field.name] = write(item, field.type);
    else if (field.isAlwaysWritten)
      result[field.name] = field.type.kind === 'list' ? [] : write(zeroOf(field.type), field.type);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Comparing and merging

/** True when the values are the same for Go: an empty list or map is the same as a missing one. Both are compact. */
export const sameStruct = <T extends object>(a: T | undefined, b: T | undefined): boolean => equalJson(a, b);

/**
 * Fills the empty fields of `target` from `source`, as `mergo.Merge` does with structs. Both are compact; neither is
 * changed. An empty value behind a pointer counts as empty too.
 */
export function fillEmpty<K extends keyof GoStructs>(
  target: GoStructs[K],
  source: GoStructs[K],
  name: K,
): GoStructs[K] {
  return fill(target, source, rootType(name)) as GoStructs[K];
}

function fill(target: unknown, source: unknown, type: GoType): unknown {
  if (source === undefined || source === null) return target;
  if (target === undefined || target === null) return source;
  switch (type.kind) {
    case 'pointer':
      return fill(target, source, type.of);
    case 'struct':
      return fillStruct(target, source, type.name);
    case 'map':
      return fillMap(target, source);
    default:
      return isZero(target) ? source : target;
  }
}

function fillStruct(target: unknown, source: unknown, name: string): JsonObject {
  const result: JsonObject = {};
  for (const field of structOf(name).fields.values()) {
    const item = fill(own(target, field.name), own(source, field.name), field.type);
    if (item !== undefined) result[field.name] = item;
  }
  return result;
}

function fillMap(target: unknown, source: unknown): JsonObject {
  const result: JsonObject = isObject(target) ? { ...target } : {};
  for (const [key, item] of Object.entries(isObject(source) ? source : {}))
    if (isZero(own(result, key))) setOwn(result, key, item);
  return result;
}
