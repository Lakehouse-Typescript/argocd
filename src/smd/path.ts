/** Paths to fields inside an object, as `metadata.managedFields` names them. */
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { compareStrings, isObject, sortedKeys, stringifyJson } from '../json/index.ts';
import { compareValues, valueText } from './value.ts';

/** One key field of a list item: its name and value. */
export type KeyField = readonly [name: string, value: unknown];

/** Selects the item of an associative list whose key fields have these values. The fields are sorted by name. */
export interface KeyElement {
  readonly key: readonly KeyField[];
}

/** Selects the item of a set that has this value. */
export interface ValueElement {
  readonly value: unknown;
}

/**
 * One step of a path: a string is the name of a field, a number is the index of a list item, and the items of
 * associative lists and sets are found by {@link KeyElement} and {@link ValueElement}.
 */
export type PathElement = string | number | KeyElement | ValueElement;

/** The steps from an object to one of its fields. */
export type Path = readonly PathElement[];

/** The {@link KeyElement} for key fields in any order. */
export function keyElement(fields: readonly KeyField[]): KeyElement {
  return { key: fields.length < 2 ? fields : [...fields].sort((a, b) => compareStrings(a[0], b[0])) };
}

function compareKeys(a: readonly KeyField[], b: readonly KeyField[]): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const [name, value] = a[i]!;
    const [otherName, otherValue] = b[i]!;
    const order = compareStrings(name, otherName) || compareValues(value, otherValue);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** Orders path elements: field names, then keys, then set values, then indexes. Zero means that they are equal. */
export function compareElements(a: PathElement, b: PathElement): number {
  if (typeof a === 'string') return typeof b === 'string' ? compareStrings(a, b) : -1;
  if (typeof b === 'string') return 1;
  if (typeof a === 'number') return typeof b === 'number' ? a - b : 1;
  if (typeof b === 'number') return -1;
  if ('key' in a) return 'key' in b ? compareKeys(a.key, b.key) : -1;
  return 'key' in b ? 1 : compareValues(a.value, b.value);
}

/** Prints a path element for people, for example `.spec`, `[name="nginx"]`, `[="finalizer"]` or `[0]`. */
export function elementText(element: PathElement): string {
  if (typeof element === 'string') return `.${element}`;
  if (typeof element === 'number') return `[${element}]`;
  if ('value' in element) return `[=${valueText(element.value)}]`;
  return `[${element.key.map(([name, value]) => `${name}=${valueText(value)}`).join(',')}]`;
}

/** Prints a path for people, for example `.spec.containers[name="nginx"].image`. */
export const pathText = (path: Path): string => path.map(elementText).join('');

// ---------------------------------------------------------------------------------------------------------------
// FieldsV1: `f:<name>`, `k:<JSON object>`, `v:<JSON value>` and `i:<index>`

const invalid = (reason: string): ArgoError => new ArgoError('INVALID_ARGUMENT', reason);

/** The error for a JSON value that should be an object. Shows its first character, like the original. */
export const notAnObject = (reader: string, value: unknown): ArgoError =>
  invalid(`${reader}: expect { or n, but found ${JSON.stringify(value)?.[0] ?? 'nothing'}`);

function parseEmbedded(text: string): unknown {
  try {
    // Numbers are floats here, also large ones, as in the original.
    return JSON.parse(text);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', errorMessage(error), { cause: error });
  }
}

/** Parses a path element of the `FieldsV1` format. Returns `undefined` for a kind of element that is not known. */
export function parseElement(text: string): PathElement | undefined {
  if (text.length < 2) throw invalid('key must be 2 characters long:');
  if (text[1] !== ':') throw invalid(`missing colon: ${text}`);
  const content = text.slice(2);
  switch (text[0]) {
    case 'f':
      return content;
    case 'v':
      return { value: parseEmbedded(content) };
    case 'k': {
      const fields = parseEmbedded(content) ?? {};
      if (!isObject(fields)) throw notAnObject('ReadObjectCB', fields);
      return keyElement(Object.entries(fields));
    }
    case 'i':
      if (!/^[+-]?\d{1,15}$/.test(content)) {
        throw invalid(`strconv.Atoi: parsing ${quote(content)}: invalid syntax`);
      }
      return Number(content);
    default:
      return undefined;
  }
}

/** Prints a path element in the `FieldsV1` format. */
export function printElement(element: PathElement): string {
  if (typeof element === 'string') return `f:${element}`;
  if (typeof element === 'number') return `i:${element}`;
  if ('value' in element) return `v:${printValue(element.value)}`;
  return `k:{${element.key.map(([name, value]) => `${printString(name)}:${printValue(value)}`).join(',')}}`;
}

/** Quotes a string like the JSON library of the original, which has no short form for backspace and form feed. */
export function printString(text: string): string {
  return JSON.stringify(text).replace(/\\./g, (pair) =>
    pair === '\\b' ? '\\u0008' : pair === '\\f' ? '\\u000c' : pair,
  );
}

const escapeHtml = (quoted: string): string =>
  quoted.replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

function printValue(value: unknown): string {
  if (typeof value === 'string') return escapeHtml(printString(value));
  // Go writes at least two digits of an exponent.
  if (typeof value === 'number') return stringifyJson(value).replace(/e-(\d)$/, 'e-0$1');
  if (Array.isArray(value)) return `[${value.map(printValue).join(',')}]`;
  if (!isObject(value)) return String(value ?? null);
  const fields = sortedKeys(value).map((key) => `${escapeHtml(printString(key))}:${printValue(value[key])}`);
  return `{${fields.join(',')}}`;
}
