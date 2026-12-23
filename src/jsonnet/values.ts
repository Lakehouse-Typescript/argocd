/** Runtime values, lazy cells, environments and the object model. */
import {
  type FunctionNode,
  HIDDEN,
  INHERIT,
  type Node,
  type ObjectNode,
  type Parameter,
  type Visibility,
} from './ast.ts';
import type { Machine } from './machine.ts';
import type { TraceElement } from './source.ts';
import { compareStrings } from './text.ts';

/** Values that Jsonnet shares with JavaScript. */
export type Primitive = null | boolean | number | string;

/** A computed Jsonnet value. */
export type Value = Primitive | JArray | JObject | JFunction;

/** A value that is possibly not computed yet: a variable, an array element or an argument. */
export type Cell = Value | Thunk;

/** Names of the Jsonnet types, as returned by `std.type`. */
export type TypeName = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object' | 'function';

/** An expression together with its environment. It is computed at most once. */
export class Thunk {
  node: Node | null;
  env: Environment | null;
  value: Value | undefined = undefined;

  constructor(node: Node, env: Environment | null) {
    this.node = node;
    this.env = env;
  }

  resolve(value: Value): void {
    this.value = value;
    // The environment may keep a lot of memory alive.
    this.node = null;
    this.env = null;
  }
}

/** The value of a cell if it has been computed. */
export function ready(cell: Cell): Value | undefined {
  return cell instanceof Thunk ? cell.value : cell;
}

/** The variables of one scope at run time. */
export class Environment {
  readonly parent: Environment | null;
  readonly cells: Cell[];
  /** The innermost object, or null at the top level of a file. */
  readonly self: JObject | null;
  /** Which part of an object made with `+` the code belongs to; `super` continues the search behind it. */
  readonly superDepth: number;

  constructor(parent: Environment | null, cells: Cell[], self: JObject | null, superDepth: number) {
    this.parent = parent;
    this.cells = cells;
    this.self = self;
    this.superDepth = superDepth;
  }
}

export class JArray {
  readonly cells: Cell[];

  constructor(cells: Cell[]) {
    this.cells = cells;
  }
}

/** A parameter of any kind of function, as far as binding arguments is concerned. */
export interface FormalParameter {
  readonly name: string;
  readonly optional: boolean;
}

/** A function of the standard library that is implemented in TypeScript, or one supplied by the caller. */
export interface Builtin {
  readonly parameters: readonly FormalParameter[];
  /** Values for optional parameters that are not passed. A missing entry leaves the argument undefined. */
  readonly defaults: readonly (Value | undefined)[];
  /**
   * Computes the result from the arguments, which have been evaluated from left to right. Returns undefined
   * after telling the machine what to do to get the result, for example with `machine.start`.
   */
  readonly run: (machine: Machine, args: Value[]) => Value | undefined;
}

export class JFunction {
  readonly node: FunctionNode | null;
  readonly env: Environment | null;
  readonly builtin: Builtin | null;

  constructor(node: FunctionNode | null, env: Environment | null, builtin: Builtin | null) {
    this.node = node;
    this.env = env;
    this.builtin = builtin;
  }

  get parameters(): readonly FormalParameter[] {
    if (this.builtin !== null) return this.builtin.parameters;
    return this.node!.parameters.map((parameter: Parameter) => ({
      name: parameter.name,
      optional: parameter.defaultValue !== undefined,
    }));
  }
}

/** The definition of a field, before it is bound to an object. */
export interface FieldTemplate {
  /** The body, or null for a field with a fixed value. */
  readonly body: Node | null;
  readonly value: Value | undefined;
  readonly visibility: Visibility;
  readonly plus: boolean;
  /** Position of the field among the values of its layer. */
  readonly slot: number;
  /** The environment of the body when it differs from the one of the layer. */
  readonly env: Environment | null;
  /** The stack frame of a `+:` field. */
  readonly trace: TraceElement;
}

export function makeField(
  body: Node,
  visibility: Visibility,
  plus: boolean,
  slot: number,
  env: Environment | null = null,
): FieldTemplate {
  return { body, value: undefined, visibility, plus, slot, env, trace: { loc: body.loc, context: '+:' } };
}

/** A field with a value that is already known. */
export function makeReadyField(value: Value, visibility: Visibility, slot: number): FieldTemplate {
  return { body: null, value, visibility, plus: false, slot, env: null, trace: { loc: '', context: '+:' } };
}

/** The fields of one object literal. Shared by all objects that the literal creates when possible. */
export class ObjectShape {
  readonly fields: ReadonlyMap<string, FieldTemplate>;
  private visible: readonly string[] | undefined;
  private all: readonly string[] | undefined;

  constructor(fields: ReadonlyMap<string, FieldTemplate>) {
    this.fields = fields;
  }

  names(includeHidden: boolean): readonly string[] {
    if (includeHidden) {
      this.all ??= [...this.fields.keys()].sort(compareStrings);
      return this.all;
    }
    this.visible ??= [...this.fields]
      .filter(([, field]) => field.visibility !== HIDDEN)
      .map(([name]) => name)
      .sort(compareStrings);
    return this.visible;
  }
}

/** The part of an object that comes from a single object literal. */
export class Layer {
  readonly size = 1;
  readonly shape: ObjectShape;
  /** The environment of the literal. Null for objects made by library functions. */
  readonly env: Environment | null;
  /** The literal, when it has locals or asserts to evaluate with the fields. */
  readonly node: ObjectNode | null;
  readonly hasAsserts: boolean;

  constructor(shape: ObjectShape, env: Environment | null, node: ObjectNode | null) {
    this.shape = shape;
    this.env = env;
    this.node = node;
    this.hasAsserts = node !== null && node.asserts.length > 0;
  }
}

/** The result of `left + right`. Kept as a tree, so that adding objects takes constant time. */
export class Extended {
  readonly size: number;
  readonly left: Tree;
  readonly right: Tree;
  readonly hasAsserts: boolean;

  constructor(left: Tree, right: Tree) {
    this.left = left;
    this.right = right;
    this.size = left.size + right.size;
    this.hasAsserts = left.hasAsserts || right.hasAsserts;
  }
}

/** The result of `std.objectRemoveKey`. */
export class Restricted {
  readonly size: number;
  readonly inner: Tree;
  readonly retained: ReadonlyMap<string, Visibility>;
  readonly hasAsserts: boolean;

  constructor(inner: Tree, retained: ReadonlyMap<string, Visibility>) {
    this.inner = inner;
    this.retained = retained;
    this.size = inner.size + 1;
    this.hasAsserts = inner.hasAsserts;
  }
}

export type Tree = Layer | Extended | Restricted;

/** Everything that is computed for one layer of one object. */
export interface LayerState {
  env: Environment | null;
  /** Field values by slot. */
  readonly values: (Value | undefined)[];
}

/** Where a field was found. */
export interface FieldLocation {
  readonly field: FieldTemplate;
  readonly layer: Layer;
  readonly depth: number;
}

export class JObject {
  readonly tree: Tree;
  /** Set as soon as the asserts are being checked, because they may use the object themselves. */
  assertsChecked: boolean;
  private readonly states = new Map<number, LayerState>();
  private visible: readonly string[] | undefined;
  private all: readonly string[] | undefined;
  private visibilities: ReadonlyMap<string, Visibility> | undefined;
  /** Results of {@link find} from depth 0 for objects with several layers. */
  private found: Map<string, FieldLocation> | undefined;

  constructor(tree: Tree) {
    this.tree = tree;
    this.assertsChecked = !tree.hasAsserts;
  }

  /** The value of a field if it has already been computed and nothing stands in the way of using it. */
  peek(name: string): Value | undefined {
    if (!this.assertsChecked) return undefined;
    const location = this.find(0, name);
    if (location === undefined) return undefined;
    return location.field.value ?? this.states.get(location.depth)?.values[location.field.slot];
  }

  state(depth: number): LayerState {
    let state = this.states.get(depth);
    if (state === undefined) {
      state = { env: null, values: [] };
      this.states.set(depth, state);
    }
    return state;
  }

  /** Looks a field up, starting at the given depth (0 is the rightmost operand of a chain of `+`). */
  find(from: number, name: string): FieldLocation | undefined {
    const { tree } = this;
    if (tree instanceof Layer) {
      if (from > 0) return undefined;
      const field = tree.shape.fields.get(name);
      return field === undefined ? undefined : { field, layer: tree, depth: 0 };
    }
    if (from > 0) return findField(tree, from, name);
    let location = this.found?.get(name);
    if (location === undefined) {
      location = findField(tree, 0, name);
      if (location !== undefined) {
        this.found ??= new Map();
        this.found.set(name, location);
      }
    }
    return location;
  }

  /** Field names in code point order. */
  names(includeHidden: boolean): readonly string[] {
    if (this.tree instanceof Layer) return this.tree.shape.names(includeHidden);
    if (includeHidden) {
      this.all ??= [...this.visibility().keys()].sort(compareStrings);
      return this.all;
    }
    this.visible ??= [...this.visibility()]
      .filter(([, visibility]) => visibility !== HIDDEN)
      .map(([name]) => name)
      .sort(compareStrings);
    return this.visible;
  }

  hasField(name: string, includeHidden: boolean): boolean {
    if (this.tree instanceof Layer) {
      const field = this.tree.shape.fields.get(name);
      return field !== undefined && (includeHidden || field.visibility !== HIDDEN);
    }
    const visibility = this.visibility().get(name);
    return visibility !== undefined && (includeHidden || visibility !== HIDDEN);
  }

  /** The visibility of every field. */
  visibility(): ReadonlyMap<string, Visibility> {
    this.visibilities ??= collectVisibility(this.tree);
    return this.visibilities;
  }
}

/**
 * The lookup of go-jsonnet, including the detail that a key removed by `std.objectRemoveKey` is still found
 * when another object has been added on the right.
 */
function findField(root: Tree, from: number, name: string): FieldLocation | undefined {
  // Subtrees to search after the current one, innermost last.
  const pending: { tree: Tree; depth: number }[] = [];
  let tree = root;
  let depth = 0;
  for (;;) {
    if (tree instanceof Extended) {
      const leftDepth = depth + tree.right.size;
      if (leftDepth > from) {
        pending.push({ tree: tree.left, depth: leftDepth });
        tree = tree.right;
      } else {
        tree = tree.left;
        depth = leftDepth;
      }
      continue;
    }
    if (tree instanceof Restricted) {
      if (depth !== from || tree.retained.has(name)) {
        tree = tree.inner;
        depth++;
        continue;
      }
    } else if (depth >= from) {
      const field = tree.shape.fields.get(name);
      if (field !== undefined) return { field, layer: tree, depth };
    }
    const next = pending.pop();
    if (next === undefined) return undefined;
    tree = next.tree;
    depth = next.depth;
  }
}

function collectVisibility(root: Tree): ReadonlyMap<string, Visibility> {
  const result = new Map<string, Visibility>();
  const pending: Tree[] = [root];
  for (let tree = pending.pop(); tree !== undefined; tree = pending.pop()) {
    if (tree instanceof Extended) {
      pending.push(tree.right, tree.left);
    } else if (tree instanceof Restricted) {
      for (const [name, visibility] of tree.retained) override(result, name, visibility);
    } else {
      for (const [name, field] of tree.shape.fields) override(result, name, field.visibility);
    }
  }
  return result;
}

function override(result: Map<string, Visibility>, name: string, visibility: Visibility): void {
  if (visibility !== INHERIT || !result.has(name)) result.set(name, visibility);
}

/** The layers of an object with their depths, from right to left. */
export function layersOf(root: Tree): { layer: Layer; depth: number }[] {
  const result: { layer: Layer; depth: number }[] = [];
  const pending: { tree: Tree; depth: number }[] = [{ tree: root, depth: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { tree, depth } = next;
    if (tree instanceof Extended) {
      pending.push({ tree: tree.left, depth: depth + tree.right.size }, { tree: tree.right, depth });
    } else if (tree instanceof Restricted) {
      pending.push({ tree: tree.inner, depth: depth + 1 });
    } else {
      result.push({ layer: tree, depth });
    }
  }
  return result;
}

/** An object whose field values are all known. */
export function makeObject(
  fields: Iterable<readonly [string, Value]>,
  visibility: Visibility = INHERIT,
): JObject {
  const templates = new Map<string, FieldTemplate>();
  for (const [name, value] of fields) templates.set(name, makeReadyField(value, visibility, templates.size));
  return new JObject(new Layer(new ObjectShape(templates), null, null));
}

export function typeOf(value: Value): TypeName {
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      if (value === null) return 'null';
      if (value instanceof JObject) return 'object';
      return value instanceof JArray ? 'array' : 'function';
  }
}
