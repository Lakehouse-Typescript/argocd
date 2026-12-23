/** What the walks over typed values share: which part of a type applies, list item keys and error reports. */
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { isObject, type JsonObject, own } from '../json/index.ts';
import {
  elementText,
  type KeyElement,
  type KeyField,
  keyElement,
  type PathElement,
  type ValueElement,
} from './path.ts';
import type { Atom, ListType, MapType, Scalar, Schema, TypeRef } from './schema.ts';
import { goSyntax, goText, goType, isScalar } from './value.ts';

/** Something in a value that does not fit its type. */
export interface Problem {
  path: string;
  readonly message: string;
}

/** A new problem at the current place; {@link addPrefix} completes the path on the way up. */
export const problem = (message: string): Problem => ({ path: '', message });

/** Puts a path element before the paths of all problems from position `start` on. */
export function addPrefix(problems: readonly Problem[], start: number, element: PathElement): void {
  for (let i = start; i < problems.length; i++) problems[i]!.path = elementText(element) + problems[i]!.path;
}

/** Throws one error with all problems, if there are any. */
export function throwProblems(problems: readonly Problem[]): void {
  if (problems.length === 0) return;
  const lines = problems.map(({ path, message }) => (path === '' ? message : `${path}: ${message}`));
  throw new ArgoError(
    'INVALID_ARGUMENT',
    lines.length === 1 ? lines[0]! : ['errors:', ...lines].join('\n  '),
  );
}

/** Resolves a type or reports that it does not exist. */
export function resolveType(schema: Schema, ref: TypeRef, problems: Problem[]): Atom | undefined {
  const atom = schema.resolve(ref);
  if (!atom) {
    problems.push(problem(`schema error: no type found matching: ${ref.namedType ?? 'inlined type'}`));
  } else if (!atom.map && atom.scalar === undefined && !atom.list) {
    const name = ref.namedType === undefined ? 'inlined' : `named type: ${ref.namedType}`;
    problems.push(problem(`schema error: invalid atom: ${name}`));
    return undefined;
  }
  return atom;
}

/** The kinds of value a type may treat a value as; `any` when the value does not decide between several. */
export type Shape = 'map' | 'scalar' | 'list' | 'any';

/** Finds out which of the kinds that a type allows applies to a value. */
export function shapeOf(atom: Atom, value: unknown): Shape {
  if (atom.map && (isObject(value) || (atom.scalar === undefined && !atom.list))) return 'map';
  if (atom.scalar !== undefined && (isScalar(value) || (!atom.map && !atom.list))) return 'scalar';
  if (atom.list && (Array.isArray(value) || (!atom.map && atom.scalar === undefined))) return 'list';
  return 'any';
}

/** Handles a value as one kind of value. */
export interface AtomHandler<T> {
  map(type: MapType): T;
  scalar(type: Scalar): T;
  list(type: ListType): T;
}

/** Calls the handler for a shape. With `any`, maps come first, then scalars, then lists. */
export function handleAtom<T>(atom: Atom, shape: Shape, handler: AtomHandler<T>): T | undefined {
  if (atom.map && (shape === 'map' || shape === 'any')) return handler.map(atom.map);
  if (atom.scalar !== undefined && (shape === 'scalar' || shape === 'any'))
    return handler.scalar(atom.scalar);
  return atom.list && handler.list(atom.list);
}

/** Reports a value that is not of the given scalar type. Null fits every type. */
export function scalarProblem(type: Scalar, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  switch (type) {
    case 'numeric':
      if (typeof value === 'number' || typeof value === 'bigint') return undefined;
      return `expected numeric (int or float), got ${goType(value)}`;
    case 'string':
      if (typeof value === 'string') return undefined;
      return `expected string, got &value.valueUnstructured{Value:${goSyntax(value)}}`;
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `expected boolean, got ${pointerText(value)}`;
    case 'untyped':
      return isScalar(value) ? undefined : `expected any scalar, got ${pointerText(value)}`;
    default:
      return `unexpected scalar type in schema: ${type satisfies never}`;
  }
}

/** Prints a value like Go prints a pointer to a struct that holds it. */
export const pointerText = (value: unknown): string => `&{${goText(value)}}`;

const NO_TYPE: TypeRef = { inlined: {} };

/** The type of a map entry. */
export const entryType = (type: MapType, key: string): TypeRef =>
  type.fields.get(key)?.type ?? type.elementType ?? NO_TYPE;

/** True for a map without entries. */
export function isEmptyMap(map: JsonObject): boolean {
  for (const key in map) if (map[key] !== undefined) return false;
  return true;
}

/** The path element of an item of an associative list. Throws when the item has none. */
export function itemElement(schema: Schema, type: ListType, item: unknown): KeyElement | ValueElement {
  if (type.elementRelationship !== 'associative') throw invalid('invalid indexing of non-associative list');
  if (type.keys.length > 0) return keyedItemElement(schema, type, item);
  if (isObject(item)) throw invalid("associative list without keys has an element that's a map type");
  if (Array.isArray(item)) throw invalid('not supported: associative list with lists as elements');
  if (item === null) throw invalid("associative list without keys has an element that's an explicit null");
  return { value: item };
}

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

function keyedItemElement(schema: Schema, type: ListType, item: unknown): KeyElement {
  if (item === null) throw invalid('associative list with keys may not have a null element');
  if (!isObject(item)) throw invalid('associative list with keys may not have non-map elements');
  const fields: KeyField[] = [];
  for (const name of type.keys) {
    // A key field without a value and without a default is left out: that is a different item.
    const given = own(item, name);
    const value = given === undefined ? keyDefault(schema, type, name) : given;
    if (value !== undefined) fields.push([name, value]);
  }
  if (fields.length === 0) {
    throw invalid(
      `associative list with keys has an element that omits all key fields [${type.keys.map((key) => quote(key)).join(' ')}] (and doesn't have default values for any key fields)`,
    );
  }
  return keyElement(fields);
}

function keyDefault(schema: Schema, type: ListType, name: string): unknown {
  const atom = schema.resolve(type.elementType);
  const reason = !atom
    ? 'invalid elementType for list'
    : !atom.map && 'associative list may not have non-map types';
  if (reason) throw invalid(`couldn't find default value for ${name}: ${reason}`);
  return atom?.map?.fields.get(name)?.default ?? undefined;
}

/** Like {@link itemElement}, but reports a problem and returns `undefined` when the item has no path element. */
export function tryItemElement(
  schema: Schema,
  type: ListType,
  items: readonly unknown[],
  index: number,
  problems: Problem[],
): KeyElement | ValueElement | undefined {
  try {
    return itemElement(schema, type, items[index]);
  } catch (error) {
    problems.push(problem(`element ${index}: ${errorMessage(error)}`));
    return undefined;
  }
}
