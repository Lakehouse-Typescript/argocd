/**
 * The built-in Kubernetes types: field types, patch strategies and defaults.
 *
 * Argo CD decodes built-in resources into Go structs before it compares them. That turns `cpu: 1000m` into `1`, drops
 * empty optional fields and adds the API server's defaults. The schema in `assets/kubernetes-types.json` is generated
 * from those Go structs; this module does the same conversions on plain JSON.
 */
import { readFileSync } from 'node:fs';
import { canonicalDuration } from '../duration.ts';
import { ArgoError } from '../errors.ts';
import { cloneJson, isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { DEFAULTERS } from './defaults.ts';
import { canonicalQuantity, roundToMilli } from './quantity.ts';

/** One struct field: JSON name, type, flags (`o` omitempty, `z` omitzero), patch strategy, patch merge key. */
type RawField = [name: string, type: string, flags?: string, strategy?: string, mergeKey?: string];

export type FieldSchema = {
  readonly name: string;
  readonly type: string;
  readonly omitEmpty: boolean;
  readonly omitZero: boolean;
  readonly patchStrategies: readonly string[];
  readonly mergeKey: string;
  /** The struct below this field, if `type` does not name it. */
  readonly struct?: StructSchema;
};

export type StructSchema = {
  /** Go name, such as `apps/v1.Deployment`. */
  readonly name: string;
  readonly fields: ReadonlyMap<string, FieldSchema>;
  /** Set when there can be other fields as well, of which nothing is known. */
  readonly isOpen?: true;
};

type SchemaFile = {
  kinds: Record<string, string>;
  names: Record<string, string>;
  structs: Record<string, RawField[] | null>; // null for structs without fields
  fields: Record<string, string>;
};

let schemaFile: SchemaFile | undefined;
const structs = new Map<string, StructSchema>();

function loadSchema(): SchemaFile {
  schemaFile ??= JSON.parse(
    readFileSync(new URL('../../assets/kubernetes-types.json', import.meta.url), 'utf8'),
  ) as SchemaFile;
  return schemaFile;
}

/** Looks a struct up by its id in the schema file. */
export function structById(id: string): StructSchema {
  let struct = structs.get(id);
  if (!struct) {
    const file = loadSchema();
    const fields = new Map<string, FieldSchema>();
    for (const [name, type, flags = '', strategy = '', mergeKey = ''] of file.structs[id] ?? []) {
      fields.set(name, {
        name,
        type,
        omitEmpty: flags.includes('o'),
        omitZero: flags.includes('z'),
        patchStrategies: strategy === '' ? [] : strategy.split(','),
        mergeKey,
      });
    }
    struct = { name: file.names[id]!, fields };
    structs.set(id, struct);
  }
  return struct;
}

/** All built-in kinds as `[apiVersion, kind]`. */
export function builtInKinds(): [apiVersion: string, kind: string][] {
  return Object.keys(loadSchema().kinds).map((key) => {
    const slash = key.lastIndexOf('/');
    return [key.slice(0, slash), key.slice(slash + 1)];
  });
}

/** The schema of a built-in kind, or `undefined` for custom resources. */
export function structForKind(apiVersion: string, kind: string): StructSchema | undefined {
  const { kinds } = loadSchema();
  const key = `${apiVersion}/${kind}`;
  return Object.hasOwn(kinds, key) ? structById(kinds[key]!) : undefined;
}

/** The schema of an object's kind, or `undefined` for custom resources. */
export function structForObject(object: unknown): StructSchema | undefined {
  const apiVersion = own(object, 'apiVersion');
  const kind = own(object, 'kind');
  return typeof apiVersion === 'string' && typeof kind === 'string'
    ? structForKind(apiVersion, kind)
    : undefined;
}

/** The struct a field type refers to, looking through pointers, lists and maps. */
export function elementStruct(type: string): StructSchema | undefined {
  const at = type.lastIndexOf('@');
  return at === -1 ? undefined : structById(type.slice(at + 1));
}

class TypeMismatch extends Error {}

const RFC3339 = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function canonicalTime(text: string, micro: boolean): string {
  const match = RFC3339.exec(text);
  const milliseconds = match ? Date.parse(match[1] + match[3]!) : Number.NaN;
  if (!match || Number.isNaN(milliseconds)) throw new TypeMismatch('time');
  const seconds = new Date(milliseconds).toISOString().slice(0, 19);
  return micro ? `${seconds}.${(match[2] ?? '.').slice(1, 7).padEnd(6, '0')}Z` : `${seconds}Z`;
}

const isInteger = (value: unknown): boolean => typeof value === 'bigint' || Number.isInteger(value);

/** Go's `omitempty`: drops empty scalars, lists, maps and nil pointers, but never structs. */
function isEmpty(value: unknown, type: string): boolean {
  if (value === null) return type[0] !== 't' && type[0] !== 'T';
  switch (type[0]) {
    case '*':
    case '@':
    case 'q':
    case 'x':
      return false;
    case '[':
    case 'y':
      return (value as string | unknown[]).length === 0;
    case '{':
      return Object.keys(value as object).length === 0;
    default:
      return value === '' || value === 0 || value === false;
  }
}

type Mode = {
  /** Fail on fields the struct does not have; otherwise they are dropped. */
  strict: boolean;
  /** Also write the fields that were not in the input but that Go always prints. */
  complete: boolean;
};

/** Decodes a JSON value into a Go type and encodes it again. Throws {@link TypeMismatch} where Go's decoder fails. */
function convert(value: unknown, type: string, mode: Mode): unknown {
  if (value === null) return null;
  switch (type[0]) {
    case '*':
      return convert(value, type.slice(1), mode);
    case '@': {
      if (!isObject(value)) throw new TypeMismatch('struct');
      return convertStruct(value, structById(type.slice(1)), mode);
    }
    case '[': {
      if (!Array.isArray(value)) throw new TypeMismatch('list');
      const element = type.slice(1);
      return value.map((item) => {
        const converted = convert(item, element, mode);
        return converted ?? zeroValue(element);
      });
    }
    case '{': {
      if (!isObject(value)) throw new TypeMismatch('map');
      const element = type.slice(1);
      const result: JsonObject = {};
      for (const key of Object.keys(value)) {
        const converted = convert(value[key], element, mode);
        setOwn(result, key, converted ?? zeroValue(element));
      }
      return result;
    }
    case 's':
      if (typeof value !== 'string') throw new TypeMismatch('string');
      return value;
    case 'b':
      if (typeof value !== 'boolean') throw new TypeMismatch('bool');
      return value;
    case 'i':
      if (!isInteger(value)) throw new TypeMismatch('integer');
      return value;
    case 'f':
      if (typeof value !== 'number' && typeof value !== 'bigint') throw new TypeMismatch('number');
      return value;
    case 'y':
      if (typeof value !== 'string' || !isBase64(value)) throw new TypeMismatch('base64');
      return value.replace(/[\r\n]/g, '');
    case 'q':
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
        throw new TypeMismatch('quantity');
      }
      try {
        return canonicalQuantity(String(value));
      } catch {
        throw new TypeMismatch('quantity');
      }
    case 'd':
      if (typeof value !== 'string') throw new TypeMismatch('duration');
      try {
        return canonicalDuration(value);
      } catch {
        throw new TypeMismatch('duration');
      }
    case 'x':
      if (typeof value !== 'string' && !isInteger(value)) throw new TypeMismatch('int-or-string');
      return value;
    case 't':
    case 'T':
      if (typeof value !== 'string') throw new TypeMismatch('time');
      return canonicalTime(value, type === 'T');
    default:
      return value;
  }
}

function isBase64(text: string): boolean {
  const plain = text.replace(/[\r\n]/g, '');
  return plain.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(plain);
}

function zeroValue(type: string): unknown {
  switch (type[0]) {
    case 's':
      return '';
    case 'b':
      return false;
    case 'i':
    case 'f':
    case 'x':
      return 0;
    case 'q':
      return '0';
    case 'd':
      return '0s';
    case '@':
      return convertStruct({}, structById(type.slice(1)), { strict: false, complete: true });
    default:
      return null;
  }
}

/** The field Go decodes a JSON key into: the exact name, or else the same name in another case. */
export function findField(struct: StructSchema, key: string): FieldSchema | undefined {
  const exact = struct.fields.get(key);
  if (exact) return exact;
  // Go matches JSON field names without regard to case.
  const lower = key.toLowerCase();
  for (const field of struct.fields.values()) if (field.name.toLowerCase() === lower) return field;
  return undefined;
}

function convertStruct(value: JsonObject, struct: StructSchema, mode: Mode): JsonObject {
  const result: JsonObject = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) continue;
    const field = findField(struct, key);
    if (!field) {
      if (mode.strict) throw new TypeMismatch(`unknown field ${key}`);
      continue;
    }
    const converted = convert(item, field.type, mode) ?? zeroValue(field.type);
    if (field.omitEmpty && isEmpty(converted, field.type)) continue;
    if (field.omitZero && converted === null) continue;
    result[field.name] = converted;
  }
  if (mode.complete) {
    for (const field of struct.fields.values()) {
      if (Object.hasOwn(result, field.name) || field.omitZero) continue;
      const zero = zeroValue(field.type);
      if (!field.omitEmpty || !isEmpty(zero, field.type)) result[field.name] = zero;
    }
  }
  return result;
}

/**
 * Rewrites a built-in object the way a round trip through its Go struct does: canonical quantities and times, empty
 * optional fields dropped. Fields that were not in the input are never added. Custom resources, and objects that do
 * not fit the struct (unknown fields, wrong types), come back unchanged.
 */
export function canonicalize<T extends JsonObject>(object: T): T {
  const struct = structForObject(object);
  if (!struct) return object;
  try {
    return convertStruct(object, struct, { strict: true, complete: false }) as T;
  } catch (error) {
    if (error instanceof TypeMismatch) return object;
    throw error;
  }
}

/**
 * Decodes a built-in object into its Go struct and encodes it again. Unlike with {@link canonicalize} the result also
 * has the empty fields Go always prints, and fields the struct does not have are dropped. Returns `undefined` when
 * the object does not fit the struct.
 */
export function decodeStruct(object: JsonObject, struct: StructSchema): JsonObject | undefined {
  try {
    return convertStruct(object, struct, { strict: false, complete: true });
  } catch (error) {
    if (error instanceof TypeMismatch) return undefined;
    throw error;
  }
}

/** True for types a setting may name for a field of a custom resource, such as `core/v1/PodSpec` or `core/Quantity`. */
export const isFieldType = (name: string): boolean => Object.hasOwn(loadSchema().fields, name);

/**
 * Decodes a field of a custom resource into the named Go type and encodes it again, which writes quantities and
 * durations in their canonical form. Throws INVALID_ARGUMENT when the value does not fit.
 */
export function decodeFieldType(value: unknown, name: string): unknown {
  const type = own(loadSchema().fields, name);
  if (typeof type !== 'string') throw new ArgoError('INVALID_ARGUMENT', `type '${name}' is not supported`);
  try {
    return convert(value, type, { strict: false, complete: true }) ?? zeroValue(type);
  } catch (error) {
    if (error instanceof TypeMismatch) {
      throw new ArgoError('INVALID_ARGUMENT', `cannot read the value as ${name}: expected ${error.message}`);
    }
    throw error;
  }
}

/** A copy of an object from {@link decodeStruct} with the API server's defaults added. */
export function withDefaults(decoded: JsonObject, struct: StructSchema): JsonObject {
  const result = cloneJson(decoded);
  defaultStruct(result, struct);
  return result;
}

function defaultStruct(value: JsonObject, struct: StructSchema): void {
  DEFAULTERS.get(struct.name)?.(value);
  for (const field of struct.fields.values()) {
    const item = own(value, field.name);
    // The API group of RuntimeClass has no defaults, not even for its resource list.
    if (typeof item === 'object' && item !== null && field.name !== 'podFixed')
      defaultValue(item, field.type);
  }
}

function defaultValue(value: unknown, type: string): void {
  switch (type[0]) {
    case '*':
      defaultValue(value, type.slice(1));
      break;
    case '@':
      if (isObject(value)) defaultStruct(value, structById(type.slice(1)));
      break;
    case '[':
      if (type.includes('@') && Array.isArray(value))
        for (const item of value) defaultValue(item, type.slice(1));
      break;
    case '{':
      if (!isObject(value)) break;
      if (type === '{q') for (const key of Object.keys(value)) value[key] = roundToMilli(String(value[key]));
      else if (type.includes('@')) for (const item of Object.values(value)) defaultValue(item, type.slice(1));
      break;
  }
}
