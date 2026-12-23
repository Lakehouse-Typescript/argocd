/** Go types that are read like `encoding/json` does and written in the order of their fields. */
import { ArgoError } from '../errors.ts';
import { compareStrings, isObject, type JsonObject, own, stringifyJson } from '../json/index.ts';
import {
  anything,
  flag,
  integer,
  list,
  mapOf,
  type Read,
  type Shape,
  struct,
  text,
} from '../settings/go-decode.ts';

/** A Go type: how to read a value of it from JSON or YAML, and how to write it as JSON. */
export interface GoType<T> extends Shape<T> {
  /** JSON of the value. A missing value is written as Go writes the zero value of the type. */
  write(value: T | undefined): string;
  /** Whether `omitempty` leaves the value out. */
  isEmpty(value: T | undefined): boolean;
  /** Whether a struct leaves the field out when it is empty. */
  readonly optional?: boolean;
}

const scalar = <T>(shape: Shape<T>, type = shape.type): GoType<T> => ({
  type,
  zero: shape.zero,
  // Reads through the decoder, which recognizes the shape and accepts numbers of YAML as texts.
  read: (value, path, decoder) => decoder.read(shape, value, path) ?? shape.zero,
  write: (value) => stringifyJson(value ?? shape.zero),
  isEmpty: (value) => !value,
});

/** `string` */
export const goString: GoType<string> = scalar(text);
/** `bool` */
export const goBool: GoType<boolean> = scalar(flag);
/** `int` */
export const goInt: GoType<number> = scalar({ ...integer, type: 'int' });
/** `int64` */
export const goInt64: GoType<number> = scalar(integer);

/** `float64` */
export const goFloat: GoType<number> = scalar({
  type: 'float64',
  zero: 0,
  read(value, path, decoder) {
    if (typeof value !== 'number' && typeof value !== 'bigint')
      throw decoder.mismatch(value, path, this.type);
    return Number(value);
  },
});

/** `int64` with the option `string`: a number in quotes. */
const quotedInt: GoType<string> = {
  type: 'int64',
  zero: '0',
  read(value) {
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value).toString();
    const shown = typeof value === 'string' ? stringifyJson(value) : 'unquoted value';
    throw new ArgoError(
      'CONFIG_INVALID',
      `json: invalid use of ,string struct tag, trying to unmarshal ${shown} into int64`,
    );
  },
  write: (value) => stringifyJson(value ?? '0'),
  isEmpty: (value) => (value ?? '0') === '0',
};

/** `json.Number`: a number, or a text with one. It is written as a number. */
const goNumber: GoType<string> = {
  type: 'json.Number',
  zero: '',
  read(value, path, decoder) {
    if (typeof value === 'number' || typeof value === 'bigint') return stringifyJson(value);
    if (typeof value !== 'string') throw decoder.mismatch(value, path, this.type);
    if (/^(?:|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(value)) return value;
    throw new ArgoError(
      'CONFIG_INVALID',
      `json: invalid number literal, trying to unmarshal ${stringifyJson(value)} into Number`,
    );
  },
  write: (value) => value || '0',
  isEmpty: (value) => !value,
};

/** An interface: any JSON value. */
export const goAny: GoType<unknown> = {
  ...anything,
  write: (value) => stringifyJson(value),
  isEmpty: (value) => value === undefined || value === null,
};

/** `interface{}` as `encoding/json` reads it: all numbers are of the type `float64`. */
export const jsonValue: GoType<unknown> = { ...goAny, read: (value) => withFloats(value) };

/** `map[string]interface{}` */
export const jsonMap: GoType<JsonObject | null> = {
  ...goAny,
  type: 'map[string]interface {}',
  zero: null,
  read(value, path, decoder) {
    if (!isObject(value)) throw decoder.mismatch(value, path, this.type);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withFloats(item)]));
  },
};

function withFloats(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(withFloats);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withFloats(item)]));
}

/** `*T`: the zero value of `T` is not empty. */
export const goPointer = <T>(type: GoType<T>): GoType<T | null> => ({
  type: `*${type.type}`,
  zero: null,
  read: (value, path, decoder) => type.read(value, path, decoder),
  write: (value) => (value === undefined || value === null ? 'null' : type.write(value)),
  isEmpty: (value) => value === undefined || value === null,
});

/** `[]T` */
export const goSlice = <T>(items: GoType<T>): GoType<T[]> => ({
  ...list(items),
  write: (value) => (value ? `[${value.map((item) => items.write(item)).join(',')}]` : 'null'),
  isEmpty: (value) => !value?.length,
});

/** `map[string]T` */
export const goMap = <T>(items: GoType<T>): GoType<Map<string, T>> => ({
  ...mapOf(items),
  write(value) {
    if (!value) return 'null';
    const entries = [...value].sort(([a], [b]) => compareStrings(a, b));
    return `{${entries.map(([key, item]) => `${stringifyJson(key)}:${items.write(item)}`).join(',')}}`;
  },
  isEmpty: (value) => !value?.size,
});

/** Marks a field with `omitempty`. */
export const optional = <T>(type: GoType<T>): GoType<T> => ({ ...type, optional: true });

/** A struct with its fields in the order in which Go writes them. Reading keeps only the fields of the input. */
export function goStruct<F extends Record<string, GoType<unknown>>>(
  name: string,
  fields: F,
): GoType<{ [K in keyof F]?: Read<F[K]> }> {
  return {
    ...struct(name, fields),
    write(value) {
      const parts = Object.entries(fields).flatMap(([field, type]) => {
        const item = own(value, field);
        return type.optional && type.isEmpty(item) ? [] : [`${stringifyJson(field)}:${type.write(item)}`];
      });
      return `{${parts.join(',')}}`;
    },
    isEmpty: () => false,
  };
}

const BASIC: ReadonlyMap<string, GoType<unknown>> = new Map<string, GoType<unknown>>([
  ['string', goString],
  ['bool', goBool],
  ['int', goInt],
  ['int64', goInt64],
  ['float64', goFloat],
  ['number', goNumber],
  ['quoted', quotedInt],
]);

/**
 * Types of a Go package from a table of structs such as `{ Field: 'title:string, options?:[]*Option' }`, where `?` stands for
 * `omitempty`. `special` holds the types that decode themselves. Returns a function that finds a type.
 */
export function goTypeTable(
  packageName: string,
  structs: Readonly<Record<string, string>>,
  special: Readonly<Record<string, GoType<unknown>>> = {},
): (type: string) => GoType<unknown> {
  const known = new Map([...BASIC, ...Object.entries(special)]);
  const find = (type: string): GoType<unknown> => {
    if (type.startsWith('[]')) return goSlice(find(type.slice(2)));
    if (type.startsWith('*')) return goPointer(find(type.slice(1)));
    // Structs refer to each other, so their fields are looked up when they are needed.
    const resolve = (): GoType<unknown> => {
      const result = known.get(type) ?? build(type);
      known.set(type, result);
      return result;
    };
    return (
      known.get(type) ?? {
        type: `${packageName}.${type}`,
        zero: {},
        read: (value, path, decoder) => resolve().read(value, path, decoder),
        write: (value) => resolve().write(value),
        isEmpty: () => false,
      }
    );
  };
  const build = (name: string): GoType<unknown> => {
    const fields = structs[name];
    if (fields === undefined) throw new ArgoError('INTERNAL', `no Go type ${name}`);
    const entries = fields
      .split(', ')
      .filter(Boolean)
      .map((field): [string, GoType<unknown>] => {
        const [key = '', type = ''] = field.split(':');
        return key.endsWith('?') ? [key.slice(0, -1), optional(find(type))] : [key, find(type)];
      });
    return goStruct(`${packageName}.${name}`, Object.fromEntries(entries));
  };
  return find;
}

/** A part of a document that is JSON already. */
export class RawJson {
  readonly json: string;

  constructor(json: string) {
    this.json = json;
  }
}

/** Removes the spaces of JSON and, like {@link orderedJson}, escapes the characters of HTML. */
export function compactJson(json: string, escapeHtml = true): string {
  try {
    JSON.parse(json);
  } catch (error) {
    // The message of the parser quotes the text.
    throw new ArgoError('INVALID_ARGUMENT', json === '' ? 'unexpected end of JSON input' : 'invalid JSON', {
      cause: error,
    });
  }
  const escaped = (text: string): string =>
    escapeHtml ? text.replace(/[<>&\u2028\u2029]/g, (char) => stringifyJson(char).slice(1, -1)) : text;
  return json.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (token) => (token.startsWith('"') ? escaped(token) : ''));
}

/**
 * JSON like `encoding/json` writes it, with the keys in the order of the objects. Members that are `undefined` are
 * left out, {@link RawJson} is copied. `escapeHtml` is what the encoder of Go does unless it is told otherwise.
 */
export function orderedJson(value: unknown, escapeHtml = true): string {
  if (value instanceof RawJson) return value.json;
  if (Array.isArray(value)) return `[${value.map((item) => orderedJson(item, escapeHtml)).join(',')}]`;
  if (!isObject(value)) {
    const json = stringifyJson(value);
    return escapeHtml ? json : json.replace(/\\(?:u003([ce])|(u0026)|.)/g, unescapeHtml);
  }
  const members = Object.entries(value).filter(([, item]) => item !== undefined);
  const parts = members.map(([key, item]) => `${stringifyJson(key)}:${orderedJson(item, escapeHtml)}`);
  return `{${parts.join(',')}}`;
}

const unescapeHtml = (sequence: string, angle?: string, ampersand?: string): string => {
  if (ampersand) return '&';
  return angle ? (angle === 'c' ? '<' : '>') : sequence;
};

/** Adds line breaks to JSON like `json.MarshalIndent`, without changing the order of the keys. */
export function indentJson(json: string): string {
  let depth = 0;
  const newLine = (): string => `\n${'  '.repeat(depth)}`;
  // Strings are matched as a whole, so that the other characters are always syntax.
  return json.replace(/"(?:[^"\\]|\\.)*"|\{\}|\[\]|[{}[\],:]/g, (token) => {
    if (token === '{' || token === '[') {
      depth++;
      return token + newLine();
    }
    if (token === '}' || token === ']') {
      depth--;
      return newLine() + token;
    }
    if (token === ',') return token + newLine();
    return token === ':' ? ': ' : token;
  });
}
