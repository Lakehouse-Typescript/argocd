/** Builds the types of a cluster's resources from its OpenAPI v2 document. */
import { ArgoError } from '../errors.ts';
import { getObject, getString, isObject, type JsonObject, own, sortedKeys } from '../json/index.ts';
import type { GroupVersionKind } from '../kube/types.ts';
import {
  type Atom,
  COMMON_TYPES,
  DEDUCED,
  DEDUCED_ATOM,
  type ElementRelationship,
  type ListType,
  type Scalar,
  Schema,
  type StructField,
  type TypeRef,
  UNTYPED_ATOMIC,
} from './schema.ts';
import { ParseableType } from './typed.ts';
import { goSyntax, goText } from './value.ts';

const QUANTITY = 'io.k8s.apimachinery.pkg.api.resource.Quantity';
const RAW_EXTENSION = 'io.k8s.apimachinery.pkg.runtime.RawExtension';
const REF_PREFIX = '#/definitions/';

const gvkText = ({ group, version, kind }: GroupVersionKind): string => `${group}/${version}/${kind}`;

/** Knows the type of every kind of resource that a cluster serves. */
export class TypeParser {
  readonly #schema: Schema;
  readonly #names: ReadonlyMap<string, string>;
  /**
   * Kinds that the document defines more than once; the first definition is used. Diffs of these kinds may not be
   * accurate. It happens when an aggregated API was built with an old version of the Kubernetes libraries.
   */
  readonly duplicates: readonly GroupVersionKind[];

  /** Use {@link TypeParser.fromOpenApi}. */
  constructor(
    schema: Schema,
    names: ReadonlyMap<string, string>,
    duplicates: readonly GroupVersionKind[] = [],
  ) {
    this.#schema = schema;
    this.#names = names;
    this.duplicates = duplicates;
  }

  /**
   * Reads the answer of `/openapi/v2`. Nothing of the document is kept. Throws when a definition is not valid; the
   * original cannot use the cluster at all then.
   */
  static fromOpenApi(document: unknown): TypeParser {
    const definitions = getObject(document, 'definitions') ?? {};
    const reader = new Reader(definitions);
    const types = new Map<string, Atom>();
    const names = new Map<string, string>();
    const duplicates: GroupVersionKind[] = [];
    for (const name of sortedKeys(definitions)) {
      const kinds = kindsOf(definitions[name]);
      const duplicate = kinds.find((gvk) => names.has(gvkText(gvk)));
      const atom = reader.readDefinition(name, duplicate !== undefined);
      if (duplicate) {
        duplicates.push(duplicate);
        continue;
      }
      if (atom) types.set(name, atom);
      for (const gvk of kinds) names.set(gvkText(gvk), name);
    }
    if (reader.problems.length > 0) {
      const context =
        'error getting gvk parser: failed to create GVK parser: failed to convert models to schema';
      throw new ArgoError('KUBERNETES_API', `${context}: ${reader.problems.join('\n')}`);
    }
    for (const [name, atom] of COMMON_TYPES) types.set(name, atom);
    return new TypeParser(new Schema(types), names, duplicates);
  }

  /** The name of the type in the document, such as `io.k8s.api.apps.v1.Deployment`. */
  nameOf(gvk: GroupVersionKind): string | undefined {
    return this.#names.get(gvkText(gvk));
  }

  /** The type of a kind, or `undefined` when the cluster does not serve it. */
  typeOf(gvk: GroupVersionKind): ParseableType | undefined {
    const namedType = this.nameOf(gvk);
    return namedType === undefined ? undefined : new ParseableType(this.#schema, { namedType });
  }
}

/** The kinds that a definition describes. */
function kindsOf(definition: unknown): GroupVersionKind[] {
  const list = own(definition, 'x-kubernetes-group-version-kind');
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => ['group', 'version', 'kind'].every((key) => typeof own(item, key) === 'string'))
    .map((item) => ({
      group: getString(item, 'group'),
      version: getString(item, 'version'),
      kind: getString(item, 'kind'),
    }))
    .filter(({ kind }) => kind !== '');
}

/** Where a definition is in the document, and what holds for the definitions inside it. */
interface Context {
  /** Name of the definition and the fields down to here, for errors of the document. */
  readonly path: string;
  /** Name of the type for errors of its extensions. */
  readonly name: string;
  readonly preserveUnknownFields: boolean;
  /** Leave out errors of extensions: the definition is not going to be used. */
  readonly unused: boolean;
}

class Reader {
  readonly problems: string[] = [];
  readonly #definitions: JsonObject;

  constructor(definitions: JsonObject) {
    this.#definitions = definitions;
  }

  /** Reads a definition of the document. Returns `undefined` when it only refers to another one. */
  readDefinition(name: string, unused: boolean): Atom | undefined {
    const context: Context = { path: name, name, preserveUnknownFields: false, unused };
    const definition = own(this.#definitions, name);
    if (getString(definition, '$ref') !== '') {
      this.#readRef(definition, { ...context, unused: true });
      return undefined;
    }
    const atom = this.#readAtom(definition, context);
    return name === QUANTITY && atom.scalar !== undefined ? { scalar: 'untyped' } : atom;
  }

  #readType(definition: unknown, context: Context): TypeRef {
    if (getString(definition, '$ref') !== '') return this.#readRef(definition, context);
    return { inlined: this.#readAtom(definition, { ...context, name: `inlined in ${context.name}` }) };
  }

  #readRef(definition: unknown, context: Context): TypeRef {
    if (sizeOf(own(definition, 'properties')) > 0) fail(context, 'unallowed embedded type definition');
    if (typesOf(definition).length > 0) fail(context, "definition reference can't have a type");
    const ref = getString(definition, '$ref');
    if (!ref.startsWith(REF_PREFIX)) {
      fail(context, `unallowed reference to non-definition ${JSON.stringify(ref)}`);
    }
    const target = ref.slice(REF_PREFIX.length);
    if (!Object.hasOwn(this.#definitions, target)) {
      fail(context, `unknown model in reference: ${JSON.stringify(target)}`);
    }
    if (target === RAW_EXTENSION) return UNTYPED_ATOMIC;
    const namedType = target.slice(target.lastIndexOf('/') + 1);
    const elementRelationship = this.#mapRelationship(definition, context);
    return elementRelationship === undefined ? { namedType } : { namedType, elementRelationship };
  }

  #readAtom(definition: unknown, context: Context): Atom {
    const types = typesOf(definition);
    if (types.length > 1) fail(context, "definitions with multiple types aren't supported");
    const [type] = types;
    const properties = getObject(definition, 'properties');
    if (type === undefined)
      return properties ? this.#readStruct(definition, properties, context) : DEDUCED_ATOM;
    if (type === 'array') return { list: this.#readList(definition, context) };
    if (type !== 'object') return { scalar: readScalar(definition, type, context) };
    if (properties) return this.#readStruct(definition, properties, context);
    const items = getObject(definition, 'additionalProperties');
    return {
      map: {
        fields: new Map(),
        elementType: items ? this.#readType(items, context) : { inlined: DEDUCED_ATOM },
        elementRelationship: this.#mapRelationship(definition, context),
      },
    };
  }

  #readStruct(definition: unknown, properties: JsonObject, outer: Context): Atom {
    const preserveUnknownFields =
      outer.preserveUnknownFields || own(definition, 'x-kubernetes-preserve-unknown-fields') === true;
    const fields = new Map<string, StructField>();
    for (const name of Object.keys(properties)) {
      const property = properties[name];
      const context = { ...outer, path: `${outer.path}.${name}`, preserveUnknownFields };
      const type = this.#readType(property, context);
      const value = own(property, 'default') ?? undefined;
      fields.set(name, value === undefined ? { type } : { type, default: value });
    }
    const elementRelationship = this.#mapRelationship(definition, outer);
    return {
      map: { fields, elementType: preserveUnknownFields ? DEDUCED : undefined, elementRelationship },
    };
  }

  #readList(definition: unknown, context: Context): ListType {
    const items = own(definition, 'items');
    const item = Array.isArray(items) && items.length === 1 ? items[0] : items;
    if (!isObject(item)) fail(context, 'array should have exactly one sub-item');
    const elementType = this.#readType(item, context);
    return { elementType, ...this.#listRelationship(definition, context) };
  }

  #report(context: Context, message: string): void {
    if (!context.unused) this.problems.push(`${context.name}: ${message}`);
  }

  #mapRelationship(definition: unknown, context: Context): ElementRelationship | undefined {
    const type = own(definition, 'x-kubernetes-map-type');
    if (type === undefined) return undefined;
    if (type === 'atomic') return 'atomic';
    if (type === 'granular') return 'separable';
    this.#report(context, `unknown map type ${goText(type)}`);
    return undefined;
  }

  #listRelationship(definition: unknown, context: Context): Omit<ListType, 'elementType'> {
    const set: Omit<ListType, 'elementType'> = { elementRelationship: 'associative', keys: [] };
    const atomic: Omit<ListType, 'elementType'> = { elementRelationship: 'atomic', keys: [] };
    const listType = own(definition, 'x-kubernetes-list-type');
    if (listType !== undefined) {
      if (listType === 'atomic') return atomic;
      if (listType === 'set') return set;
      if (listType !== 'map') {
        this.#report(context, `unknown list type ${goText(listType)}`);
        return atomic;
      }
      const keys = own(definition, 'x-kubernetes-list-map-keys');
      if (Array.isArray(keys)) return { ...set, keys: keys.filter((key) => typeof key === 'string') };
      this.#report(
        context,
        keys === undefined ? 'missing map keys' : `uninterpreted map keys: ${goSyntax(keys)}`,
      );
      return set;
    }
    const strategy = own(definition, 'x-kubernetes-patch-strategy');
    if (strategy === 'merge' || strategy === 'merge,retainKeys') {
      const key = own(definition, 'x-kubernetes-patch-merge-key');
      if (typeof key === 'string') return { ...set, keys: [key] };
      if (key !== undefined) this.#report(context, `uninterpreted merge key: ${goSyntax(key)}`);
      return set;
    }
    if (strategy !== undefined && strategy !== 'retainKeys') {
      this.#report(context, `unknown patch strategy ${goText(strategy)}`);
    }
    return atomic;
  }
}

function readScalar(definition: unknown, type: string, context: Context): Scalar {
  switch (type) {
    case 'integer':
    case 'number':
      return 'numeric';
    case 'boolean':
      return 'boolean';
    case 'string': {
      const format = getString(definition, 'format');
      return format === '' || format === 'byte' ? 'string' : 'untyped';
    }
    default:
      return fail(context, `Unknown primitive type: ${JSON.stringify(type)}`);
  }
}

function fail(context: Context, message: string): never {
  const text = `error getting openapi resources: SchemaError(${context.path}): ${message}`;
  throw new ArgoError('KUBERNETES_API', text);
}

const sizeOf = (value: unknown): number => (isObject(value) ? Object.keys(value).length : 0);

function typesOf(definition: unknown): string[] {
  const type = own(definition, 'type');
  if (typeof type === 'string') return [type];
  return Array.isArray(type) ? type.filter((item) => typeof item === 'string') : [];
}
