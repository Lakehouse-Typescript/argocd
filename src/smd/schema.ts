/** Schemas: which fields an object has, and which lists and maps are owned as a whole or item by item. */
import { getArray, getObject, getString, isObject, type JsonObject, own } from '../json/index.ts';

/** The type of a scalar; `untyped` allows any. */
export type Scalar = 'numeric' | 'string' | 'boolean' | 'untyped';

/**
 * How the items of a list or map belong together. `atomic`: they are one value, with one owner. `associative` (lists
 * only): each item is found by its key fields, or by its value. `separable` (maps only, the default): each entry
 * stands alone.
 */
export type ElementRelationship = 'atomic' | 'associative' | 'separable';

/** A list type. Without keys an associative list is a set of scalars. */
export interface ListType {
  readonly elementType: TypeRef;
  readonly elementRelationship: ElementRelationship | undefined;
  readonly keys: readonly string[];
}

/** A field with a type of its own. */
export interface StructField {
  readonly type: TypeRef;
  /** The default value; only used for missing key fields of list items. */
  readonly default?: unknown;
}

/** A struct (known fields), a map (any key) or both. */
export interface MapType {
  readonly fields: ReadonlyMap<string, StructField>;
  /** The type of all other entries; `undefined` when only the known fields are allowed. */
  readonly elementType: TypeRef | undefined;
  readonly elementRelationship: ElementRelationship | undefined;
}

/** The kinds of value a type allows. */
export interface Atom {
  readonly scalar?: Scalar;
  readonly list?: ListType;
  readonly map?: MapType;
}

/** Refers to a type by name, or contains it. */
export interface TypeRef {
  readonly namedType?: string;
  readonly inlined?: Atom;
  /** Replaces the element relationship of the type. */
  readonly elementRelationship?: ElementRelationship;
}

/** A set of named types. */
export class Schema {
  readonly #types: ReadonlyMap<string, Atom>;
  readonly #overridden = new WeakMap<TypeRef, Atom>();

  constructor(types: ReadonlyMap<string, Atom>) {
    this.#types = types;
  }

  /** The type behind a reference, or `undefined` when there is none. */
  resolve(ref: TypeRef): Atom | undefined {
    if (ref.elementRelationship === undefined) return this.#lookup(ref);
    let atom = this.#overridden.get(ref);
    if (!atom) {
      atom = withRelationship(this.#lookup(ref), ref.elementRelationship);
      if (atom) this.#overridden.set(ref, atom);
    }
    return atom;
  }

  #lookup(ref: TypeRef): Atom | undefined {
    return ref.namedType === undefined ? ref.inlined : this.#types.get(ref.namedType);
  }
}

function withRelationship(
  atom: Atom | undefined,
  elementRelationship: ElementRelationship,
): Atom | undefined {
  if (atom?.map) return { ...atom, map: { ...atom.map, elementRelationship } };
  if (atom?.list) return { ...atom, list: { ...atom.list, elementRelationship } };
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Free-form values

/** Refers to a free-form value that has one owner. */
export const UNTYPED_ATOMIC: TypeRef = { namedType: '__untyped_atomic_' };
/** Refers to a free-form value of which each map entry has its own owner; a list has one owner. */
export const DEDUCED: TypeRef = { namedType: '__untyped_deduced_' };

const freeForm = (entryType: TypeRef, elementRelationship: ElementRelationship): Atom => ({
  scalar: 'untyped',
  list: { elementType: UNTYPED_ATOMIC, elementRelationship: 'atomic', keys: [] },
  map: { fields: new Map(), elementType: entryType, elementRelationship },
});

/** The type that {@link DEDUCED} refers to. */
export const DEDUCED_ATOM: Atom = freeForm(DEDUCED, 'separable');

/** The types that {@link UNTYPED_ATOMIC} and {@link DEDUCED} refer to; every schema needs them. */
export const COMMON_TYPES: readonly (readonly [name: string, type: Atom])[] = [
  ['__untyped_atomic_', freeForm(UNTYPED_ATOMIC, 'atomic')],
  ['__untyped_deduced_', DEDUCED_ATOM],
];

// ---------------------------------------------------------------------------------------------------------------
// The file format of structured-merge-diff

/** Reads a schema in the format of structured-merge-diff: `{ types: [{ name, scalar | list | map }] }`. */
export function readSchema(definition: unknown): Schema {
  const types = getArray(definition, 'types').map(
    (type) => [getString(type, 'name'), readAtom(type)] as const,
  );
  return new Schema(new Map(types));
}

const relationshipOf = (definition: unknown): ElementRelationship | undefined =>
  own(definition, 'elementRelationship') as ElementRelationship | undefined;

function readAtom(definition: unknown): Atom {
  const scalar = own(definition, 'scalar') as Scalar | undefined;
  const list = getObject(definition, 'list');
  const map = getObject(definition, 'map');
  return {
    ...(scalar === undefined ? undefined : { scalar }),
    ...(list && { list: readList(list) }),
    ...(map && { map: readMap(map) }),
  };
}

const readList = (list: JsonObject): ListType => ({
  elementType: readRef(own(list, 'elementType')),
  elementRelationship: relationshipOf(list),
  keys: getArray(list, 'keys') as string[],
});

function readMap(map: JsonObject): MapType {
  const fields = getArray(map, 'fields').map((field): [string, StructField] => {
    const type = readRef(own(field, 'type'));
    const value = own(field, 'default');
    return [getString(field, 'name'), value === undefined ? { type } : { type, default: value }];
  });
  const elementType = own(map, 'elementType');
  return {
    fields: new Map(fields),
    elementType: isObject(elementType) ? readRef(elementType) : undefined,
    elementRelationship: relationshipOf(map),
  };
}

function readRef(definition: unknown): TypeRef {
  const namedType = own(definition, 'namedType');
  const relationship = relationshipOf(definition);
  const target = typeof namedType === 'string' ? { namedType } : { inlined: readAtom(definition) };
  return relationship === undefined ? target : { ...target, elementRelationship: relationship };
}
