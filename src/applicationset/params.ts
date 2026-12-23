/** The parameters that generators produce and templates use. */

import { ArgoError } from '../errors.ts';
import { Budget, DEFAULT_LIMITS } from '../gotemplate/context.ts';
import { sprint } from '../gotemplate/fmt.ts';
import { encodeJson } from '../gotemplate/json.ts';
import {
  type GoField,
  GoInt,
  GoMap,
  GoObject,
  GoSlice,
  toGoValue,
  type Value,
} from '../gotemplate/values.ts';
import { isObject, type JsonObject, own, setOwn, stringifyJson } from '../json/index.ts';

/**
 * One set of parameters, by name. The values are plain JSON, or typed values of `src/gotemplate` where the type makes
 * a difference for templates: a `map[string]string`, a `[]string` or an integer.
 */
export type Params = JsonObject;

/** The entries of a plain object or of a typed map; `undefined` for anything else. */
function entriesOf(value: unknown): [string, unknown][] | undefined {
  if (value instanceof GoMap) return value.keys().map((key) => [key, value.get(key)]);
  return isPlainObject(value) ? Object.entries(value) : undefined;
}

const isPlainObject = (value: unknown): value is JsonObject =>
  isObject(value) && !(value instanceof GoSlice) && !(value instanceof GoInt) && !(value instanceof GoObject);

/** The value of a parameter as Go prints it with `%v`. */
export function printParam(value: unknown): string {
  return typeof value === 'string' ? value : sprint(new Budget(DEFAULT_LIMITS), [toGoValue(value)]);
}

/** Numbers as Go reads JSON without a type: as float64, also those that are too large for that to be exact. */
function withFloats(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(withFloats);
  return isObject(value) ? paramsOf(value) : value;
}

/** Parameters from a JSON object. */
export function paramsOf(object: JsonObject): Params {
  const result: Params = {};
  for (const [key, value] of Object.entries(object)) setOwn(result, key, withFloats(value));
  return result;
}

/** Copies parameters, so that a change of the copy does not show in the original. */
export function cloneParams(params: Params): Params {
  const result: Params = {};
  for (const [key, value] of Object.entries(params)) setOwn(result, key, cloneValue(value));
  return result;
}

function cloneValue(value: unknown): unknown {
  if (value instanceof GoMap) return new GoMap(value.elem, entriesOf(value));
  if (Array.isArray(value)) return value.map(cloneValue);
  return isPlainObject(value) ? cloneParams(value) : value;
}

/** Every value by the path to it, such as `metadata.labels.team` or `items.0`, printed as text. */
export function flattenParams(params: Params): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (value: unknown, path: string): void => {
    let entries: [string, unknown][] | undefined;
    if (Array.isArray(value)) entries = value.map((item, index) => [String(index), item]);
    else if (!(value instanceof GoMap) || value.elem === 'string') entries = entriesOf(value);
    if (!entries) setOwn(result, path, printParam(value));
    else for (const [key, item] of entries) visit(item, `${path}.${key}`);
  };
  for (const [key, value] of Object.entries(params)) visit(value, key);
  return result;
}

/** Combines two sets of texts. Throws INVALID_ARGUMENT when they have different values for one name. */
export function combineTexts(a: Params, b: Params): Params {
  const result: Params = {};
  for (const [key, value] of Object.entries(a)) setOwn(result, key, printParam(value));
  for (const [key, item] of Object.entries(b)) {
    const value = printParam(item);
    const current = own(result, key);
    if (current !== undefined && current !== value) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `found duplicate key ${key} with different value, a: ${String(current)} ,b: ${value}`,
      );
    }
    setOwn(result, key, value);
  }
  return result;
}

/** Puts the values of `override` over those of `base`; maps in both are merged. Neither argument is changed. */
export function mergeParams(base: Params, override: Params): Params {
  const result: Params = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = own(result, key);
    setOwn(result, key, mergeValue(existing, value));
  }
  return result;
}

function mergeValue(existing: unknown, value: unknown): unknown {
  const before = entriesOf(existing);
  const after = entriesOf(value);
  if (!before || !after || before.length === 0) return value;
  const merged = mergeParams(fromEntries(before), fromEntries(after));
  const isTyped = existing instanceof GoMap && value instanceof GoMap && existing.elem === value.elem;
  return isTyped ? new GoMap(existing.elem, Object.entries(merged)) : merged;
}

function fromEntries(entries: [string, unknown][]): Params {
  const object: Params = {};
  for (const [key, item] of entries) setOwn(object, key, item);
  return object;
}

/** A value as JSON, with sorted keys and the escapes of Go. */
export const encodeParam = (value: Params): string =>
  encodeJson(toGoValue(value), { escapeHtml: true }, new Budget(DEFAULT_LIMITS));

/** JSON that the original passes to templates without decoding it: they see the bytes of its text. */
class RawJson extends GoObject {
  override readonly type = 'v1.JSON';
  readonly #value: Value;
  readonly #bytes: GoSlice;

  constructor(value: unknown) {
    super();
    this.#value = toGoValue(value);
    const bytes = Buffer.from(stringifyJson(value));
    this.#bytes = new GoSlice(
      'uint8',
      Array.from(bytes, (byte) => new GoInt('uint8', byte)),
    );
  }

  override fields(): readonly GoField[] {
    return [{ name: 'Raw', type: '[]uint8', value: this.#bytes }];
  }

  override toJson(): Value {
    return this.#value;
  }
}

/** The `generator` parameter of plugins: what the ApplicationSet passes to the plugin. */
export function pluginInput(parameters: JsonObject): Params {
  const raw = Object.entries(parameters).map(([key, value]): [string, RawJson] => [key, new RawJson(value)]);
  const typed = new GoMap('v1.JSON', raw);
  return { input: new GoMap('v1alpha1.PluginParameters', [['parameters', typed]]) };
}
