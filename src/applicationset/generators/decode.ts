/** Reads JSON and YAML into the type `[]map[string]interface{}` of Go. */
import { ArgoError, wrapError } from '../../errors.ts';
import { isObject } from '../../json/index.ts';
import { parseYaml } from '../../yaml/index.ts';
import { type Params, paramsOf } from '../params.ts';

/** The error of Go for a value of the wrong type. */
export const mismatch = (value: unknown, type: string, place = 'Go value'): ArgoError => {
  let kind: string = typeof value;
  if (Array.isArray(value)) kind = 'array';
  else if (kind === 'boolean') kind = 'bool';
  else if (kind === 'bigint') kind = 'number';
  return new ArgoError('INVALID_ARGUMENT', `json: cannot unmarshal ${kind} into ${place} of type ${type}`);
};

/**
 * The objects of a list; `null` counts as an empty one. Throws INVALID_ARGUMENT for other values.
 *
 * @param field The field of a Go struct that has the list, for the error.
 */
export function decodeObjects(value: unknown, field = ''): Params[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value))
    throw mismatch(value, '[]map[string]interface {}', field === '' ? undefined : `Go struct field ${field}`);
  return value.map((item, index) => decodeObject(item, `${field}.${index}`));
}

/** An object; `null` counts as an empty one. Throws INVALID_ARGUMENT for other values. */
export function decodeObject(value: unknown, place?: string): Params {
  if (value === null) return {};
  if (!isObject(value)) throw mismatch(value, 'map[string]interface {}', place);
  return paramsOf(value);
}

/** The objects of a YAML list. */
export const decodeYamlObjects = (text: string): Params[] => decode(text, (value) => decodeObjects(value));

/** The objects of a YAML text that has either one object or a list of them. An empty text is an empty object. */
export const decodeYamlObjectOrObjects = (text: string): Params[] =>
  decode(text, (value) => decodeObjects(isObject(value) || value === null ? [value] : value));

function decode(text: string, read: (value: unknown) => Params[]): Params[] {
  let value: unknown;
  try {
    value = parseYaml(text);
  } catch (error) {
    throw wrapError('error converting YAML to JSON', error);
  }
  try {
    return read(value);
  } catch (error) {
    throw wrapError('error unmarshaling JSON: while decoding JSON', error);
  }
}
