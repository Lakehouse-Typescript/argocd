/** Reads YAML and JSON settings into typed values with the tolerance and the messages of Go's decoders. */
import { ArgoError, errorMessage } from '../errors.ts';
import { formatFloat, numberError, parseInt64 } from '../gotemplate/strconv.ts';
import { isObject, type JsonObject, own, parseJson, setOwn, sortedKeys } from '../json/index.ts';
import { parseYaml } from '../yaml/index.ts';

type Path = readonly string[];

/** How to read one Go type. */
export interface Shape<T> {
  /** Name of the Go type, for error messages. */
  readonly type: string;
  /** What a list or map holds for `null`. Everywhere else `null` reads as if the value was missing. */
  readonly zero: T;
  /** The type decodes itself and wants to see `null` when it is the value of a struct field. */
  readonly readsNull?: boolean;
  read(value: unknown, path: Path, decoder: Decoder): T;
}

/** What a shape reads. */
export type Read<S> = S extends Shape<infer T> ? T : never;

class Decoder {
  readonly #root: string;
  readonly #isYaml: boolean;
  /** The first value of a wrong type. Everything else is still read. */
  problem: unknown;

  /** @param root Name of the struct that is read, which errors of the JSON decoder mention. */
  constructor(root: string, isYaml: boolean) {
    this.#root = root;
    this.#isYaml = isYaml;
  }

  /** The keys in the order in which the original reads them: YAML is sorted when it becomes JSON. */
  keysOf(value: JsonObject): string[] {
    return this.#isYaml ? sortedKeys(value) : Object.keys(value);
  }

  /** Reads a value; `undefined` when it has the wrong type. */
  read<T>(shape: Shape<T>, value: unknown, path: Path): T | undefined {
    // YAML has no quotes around many texts that look like numbers.
    const isText = (shape as Shape<unknown>) === text;
    try {
      return shape.read(this.#isYaml && isText ? scalarText(value) : value, path, this);
    } catch (error) {
      this.problem ??= error;
      return undefined;
    }
  }

  /** Reads a whole document. Throws CONFIG_INVALID when any value in it has the wrong type. */
  readAll<T>(shape: Shape<T>, value: unknown): T | undefined {
    const result = value === null ? undefined : this.read(shape, value, []);
    if (this.problem !== undefined) throw this.problem;
    return result;
  }

  mismatch(value: unknown, path: Path, type: string): ArgoError {
    const field = path.join('.');
    const place = `${/(?:^|\.)\d+$/.test(field) ? '' : 'Go struct field '}${this.#root}.${field}`;
    const target = path.length === 0 ? 'Go value' : place;
    return new ArgoError(
      'CONFIG_INVALID',
      `json: cannot unmarshal ${jsonType(value)} into ${target} of type ${type}`,
    );
  }
}

function scalarText(value: unknown): unknown {
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return typeof value === 'number' ? formatFloat(shortFloat(value), 'g', -1) : value;
}

/** The number with the fewest digits that is the same as a 32-bit float; larger integers stay exact. */
function shortFloat(value: number): number {
  if (Number.isInteger(value)) return value;
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === Math.fround(value)) return short;
  }
  return Number(value.toPrecision(9));
}

function jsonType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'bigint' ? 'number' : typeof value;
}

/** `string` */
export const text: Shape<string> = {
  type: 'string',
  zero: '',
  read(value, path, decoder) {
    if (typeof value !== 'string') throw decoder.mismatch(value, path, this.type);
    return value;
  },
};

/** `string` in a type that decodes itself, for which the YAML decoder does not turn numbers into texts. */
export const strictText: Shape<string> = { ...text };

/** `bool` */
export const flag: Shape<boolean> = {
  type: 'bool',
  zero: false,
  read(value, path, decoder) {
    if (typeof value !== 'boolean') throw decoder.mismatch(value, path, this.type);
    return value;
  },
};

/** `int64`. Numbers beyond 2^53 are rounded. */
export const integer: Shape<number> = {
  type: 'int64',
  zero: 0,
  read(value, path, decoder) {
    if (typeof value !== 'bigint' && !Number.isInteger(value)) throw decoder.mismatch(value, path, this.type);
    return Number(value);
  },
};

/** Any JSON value. */
export const anything: Shape<unknown> = {
  type: 'interface {}',
  zero: null,
  read: (value) => value,
};

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** `[]byte`, kept in its base64 form. */
export const base64: Shape<string> = {
  type: '[]uint8',
  zero: '',
  read(value, path, decoder) {
    const encoded = typeof value === 'string' ? value.replace(/[\r\n]/g, '') : value;
    if (typeof encoded !== 'string' || !BASE64.test(encoded)) throw decoder.mismatch(value, path, this.type);
    return encoded;
  },
};

/** A slice. */
export const list = <T>(items: Shape<T>): Shape<T[]> => ({
  type: `[]${items.type}`,
  zero: [],
  read(value, path, decoder) {
    if (!Array.isArray(value)) throw decoder.mismatch(value, path, this.type);
    return value.map((item, index) =>
      item === null ? items.zero : (decoder.read(items, item, [...path, String(index)]) ?? items.zero),
    );
  },
});

/** A map with text keys. */
export const mapOf = <T>(items: Shape<T>): Shape<Map<string, T>> => ({
  type: `map[string]${items.type}`,
  zero: new Map(),
  read(value, path, decoder) {
    if (!isObject(value)) throw decoder.mismatch(value, path, this.type);
    const entries = sortedKeys(value).map((key): [string, T] => {
      const item = own(value, key);
      return [key, item === null ? items.zero : (decoder.read(items, item, [...path, key]) ?? items.zero)];
    });
    return new Map(entries);
  },
});

/** What {@link struct} reads: only the fields that the input has. */
export type Fields<F> = { [K in keyof F]?: Read<F[K]> };

/** A struct. Fields are found in any letter case, those that it does not have are dropped. */
export function struct<F extends Record<string, Shape<unknown>>>(type: string, fields: F): Shape<Fields<F>> {
  const names = new Map(Object.keys(fields).map((name) => [name.toLowerCase(), name]));
  return {
    type,
    zero: {},
    read(value, path, decoder) {
      if (!isObject(value)) throw decoder.mismatch(value, path, type);
      const result: JsonObject = {};
      for (const key of decoder.keysOf(value)) {
        const name = Object.hasOwn(fields, key) ? key : names.get(key.toLowerCase());
        const field = name === undefined ? undefined : fields[name];
        const item = own(value, key);
        if (name === undefined || field === undefined || (item === null && !field.readsNull)) continue;
        const read = decoder.read(field, item, [...path, key]);
        if (read !== undefined) setOwn(result, name, read);
      }
      return result as Fields<F>;
    },
  };
}

/** Reads YAML as `sigs.k8s.io/yaml` does. `undefined` when the text has no value. Throws CONFIG_INVALID. */
export function decodeYaml<T>(source: string, target: Shape<T>): T | undefined {
  const { value, error } = decodeYamlPartially(source, target);
  if (error) throw error;
  return value;
}

/** Like {@link decodeYaml}, but with an error there is also a value, without what could not be read. */
export function decodeYamlPartially<T>(
  source: string,
  target: Shape<T>,
): { value: T | undefined; error?: ArgoError } {
  const failure = (context: string, cause: unknown): ArgoError =>
    new ArgoError('CONFIG_INVALID', `${context}: ${errorMessage(cause)}`, { cause });
  let input: unknown;
  try {
    input = parseYaml(source);
  } catch (error) {
    return { value: undefined, error: failure('error converting YAML to JSON', error) };
  }
  const decoder = new Decoder('', true);
  const value = input === null ? undefined : decoder.read(target, input, []);
  if (decoder.problem === undefined) return { value };
  return {
    value,
    error: failure('error unmarshaling JSON: while decoding JSON', decoder.problem),
  };
}

/** Reads a value that came from YAML, with the same tolerance as {@link decodeYaml}. Throws CONFIG_INVALID. */
export const decodeValue = <T>(value: unknown, target: Shape<T>): T | undefined =>
  new Decoder('', true).readAll(target, value);

/** Reads JSON as `encoding/json` does. `undefined` for `null`. Throws CONFIG_INVALID. */
export function decodeJson<T>(source: string, target: Shape<T>): T | undefined {
  let value: unknown;
  try {
    value = parseJson(source);
  } catch (error) {
    // The message of the parser quotes the text, which may be secret.
    throw new ArgoError('CONFIG_INVALID', source === '' ? 'unexpected end of JSON input' : 'invalid JSON', {
      cause: error instanceof SyntaxError ? undefined : error,
    });
  }
  const root = /^\[|^struct /.test(target.type) ? '' : target.type.slice(target.type.lastIndexOf('.') + 1);
  return new Decoder(root, false).readAll(target, value);
}

const TRUE = ['1', 't', 'T', 'TRUE', 'true', 'True'];
const FALSE = ['0', 'f', 'F', 'FALSE', 'false', 'False'];

/** `strconv.ParseBool`. Throws CONFIG_INVALID. */
export function parseBool(value: string): boolean {
  if (TRUE.includes(value)) return true;
  if (FALSE.includes(value)) return false;
  throw new ArgoError('CONFIG_INVALID', numberError('ParseBool', value, 'syntax'));
}

/** `strconv.ParseInt` for decimal numbers; beyond 2^53 they are rounded. Throws CONFIG_INVALID. */
export function parseInteger(value: string, goFunction = 'ParseInt'): number {
  const parsed = parseInt64(value, 10);
  if (parsed.error) throw new ArgoError('CONFIG_INVALID', numberError(goFunction, value, parsed.error));
  return Number(parsed.value);
}
