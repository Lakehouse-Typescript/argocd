/**
 * The executable form of a Jsonnet program.
 *
 * The parser produces these nodes directly: syntactic sugar (comprehensions, slices, `assert`, `%`, `in`,
 * `e {}`, methods) is already expanded the way go-jsonnet expands it, because the expansion is visible in
 * stack traces. The resolver then fills in the fields that depend on the surroundings of a node.
 */
import type { Location } from './source.ts';
import type { FieldTemplate, JFunction, ObjectShape, Primitive } from './values.ts';

export const OP_LITERAL = 0;
export const OP_VAR = 1;
export const OP_INDEX = 2;
export const OP_APPLY = 3;
export const OP_BINARY = 4;
export const OP_CONDITIONAL = 5;
export const OP_SELF = 6;
export const OP_LOCAL = 7;
export const OP_OBJECT = 8;
export const OP_ARRAY = 9;
export const OP_FUNCTION = 10;
export const OP_AND = 11;
export const OP_OR = 12;
export const OP_UNARY = 13;
export const OP_SUPER_INDEX = 14;
export const OP_IN_SUPER = 15;
export const OP_ERROR = 16;
export const OP_IMPORT = 17;
export const OP_ELEMENT = 18;
export const OP_OVERFLOW = 19;

/**
 * How a node takes part in naming stack frames. `NORMAL` nodes come from the source text. `SYNTHETIC` nodes
 * were invented by the desugaring: they have no context of their own and hand the context they are in to their
 * children. `TRANSPARENT` nodes also hand on the name of the variable they are bound to.
 */
export type Role = typeof NORMAL | typeof SYNTHETIC | typeof TRANSPARENT;
export const NORMAL = 0;
export const SYNTHETIC = 1;
export const TRANSPARENT = 2;

/**
 * How the context of a node follows from the context of its parent. `DIRECT` nodes share it, `THUNK` nodes are
 * evaluated later, and for `DETACHED` nodes go-jsonnet forgets to set one.
 */
export type Placement = typeof DIRECT | typeof THUNK | typeof DETACHED;
export const DIRECT = 0;
export const THUNK = 1;
export const DETACHED = 2;

/** Expressions up to this height are first tried without the evaluation machinery. */
const MAX_PEEK_HEIGHT = 4;

/** The runtime environment that a scope of the program is compiled to. */
export interface Layout {
  readonly parent: Layout | undefined;
  readonly depth: number;
  /** Number of variables. Grows while the scope is being resolved. */
  size: number;
}

abstract class BaseNode {
  readonly loc: Location;
  readonly role: Role;
  /** Name of the surrounding function, object or thunk in stack traces. Set by the resolver. */
  context: string | undefined = undefined;
  /** Set by the parser. */
  placement: Placement = DIRECT;
  /** Whether the name of the variable that the node is bound to is lost, as it is by parentheses. */
  anonymous = false;
  /**
   * Height of an expression that consists only of variables, literals, field accesses and operators; 0 for
   * all others. The evaluator computes such expressions directly when everything they need is known.
   */
  readonly peek: number;

  constructor(loc: Location, role: Role, peek: number) {
    this.loc = loc;
    this.role = role;
    this.peek = peek;
  }
}

function peekHeight(...children: Node[]): number {
  let height = 0;
  for (const child of children) {
    if (child.peek === 0) return 0;
    height = Math.max(height, child.peek);
  }
  return height < MAX_PEEK_HEIGHT ? height + 1 : 0;
}

export class LiteralNode extends BaseNode {
  readonly op = OP_LITERAL;
  readonly value: Primitive;

  constructor(loc: Location, value: Primitive, role: Role = NORMAL) {
    super(loc, role, 1);
    this.value = value;
  }
}

/** A number literal that does not fit into a double. It only fails when it is evaluated. */
export class OverflowNode extends BaseNode {
  readonly op = OP_OVERFLOW;

  constructor(loc: Location) {
    super(loc, NORMAL, 0);
  }
}

export class VarNode extends BaseNode {
  readonly op = OP_VAR;
  readonly name: string;
  /** How many environments to go up, and the slot there. Set by the resolver. */
  hops = 0;
  slot = 0;

  constructor(loc: Location, name: string, role: Role = NORMAL) {
    super(loc, role, 1);
    this.name = name;
  }
}

export class SelfNode extends BaseNode {
  readonly op = OP_SELF;

  constructor(loc: Location, role: Role = NORMAL) {
    super(loc, role, 1);
  }
}

export class IndexNode extends BaseNode {
  readonly op = OP_INDEX;
  readonly target: Node;
  readonly index: Node;
  /** The index when it is a literal string. */
  readonly name: string | undefined;

  constructor(loc: Location, target: Node, index: Node, role: Role = NORMAL) {
    super(loc, role, peekHeight(target, index));
    this.target = target;
    this.index = index;
    this.name = literalString(index);
  }
}

export class SuperIndexNode extends BaseNode {
  readonly op = OP_SUPER_INDEX;
  readonly index: Node;

  constructor(loc: Location, index: Node) {
    super(loc, NORMAL, 0);
    this.index = index;
  }
}

export class InSuperNode extends BaseNode {
  readonly op = OP_IN_SUPER;
  readonly index: Node;

  constructor(loc: Location, index: Node) {
    super(loc, NORMAL, 0);
    this.index = index;
  }
}

export class ArrayNode extends BaseNode {
  readonly op = OP_ARRAY;
  readonly elements: readonly Node[];

  constructor(loc: Location, elements: readonly Node[], role: Role = NORMAL) {
    super(loc, role, 0);
    this.elements = elements;
  }
}

/** Binary operators that evaluate both operands. `%` and `in` are calls of library functions. */
export type BinaryOperator =
  '*' | '/' | '+' | '-' | '<<' | '>>' | '<' | '<=' | '>' | '>=' | '==' | '!=' | '&' | '^' | '|';

export class BinaryNode extends BaseNode {
  readonly op = OP_BINARY;
  readonly operator: BinaryOperator;
  readonly left: Node;
  readonly right: Node;

  constructor(loc: Location, operator: BinaryOperator, left: Node, right: Node) {
    super(loc, NORMAL, peekHeight(left, right));
    this.operator = operator;
    this.left = left;
    this.right = right;
  }
}

/** `&&` and `||`. */
export class LogicalNode extends BaseNode {
  readonly op: typeof OP_AND | typeof OP_OR;
  readonly left: Node;
  readonly right: Node;

  constructor(loc: Location, op: typeof OP_AND | typeof OP_OR, left: Node, right: Node, role: Role = NORMAL) {
    super(loc, role, peekHeight(left, right));
    this.op = op;
    this.left = left;
    this.right = right;
  }
}

export type UnaryOperator = '!' | '~' | '+' | '-';

export class UnaryNode extends BaseNode {
  readonly op = OP_UNARY;
  readonly operator: UnaryOperator;
  readonly operand: Node;

  constructor(loc: Location, operator: UnaryOperator, operand: Node) {
    super(loc, NORMAL, peekHeight(operand));
    this.operator = operator;
    this.operand = operand;
  }
}

export class ConditionalNode extends BaseNode {
  readonly op = OP_CONDITIONAL;
  readonly condition: Node;
  readonly whenTrue: Node;
  readonly whenFalse: Node;

  constructor(loc: Location, condition: Node, whenTrue: Node, whenFalse: Node, role: Role = NORMAL) {
    super(loc, role, 0);
    this.condition = condition;
    this.whenTrue = whenTrue;
    this.whenFalse = whenFalse;
  }
}

export class ErrorNode extends BaseNode {
  readonly op = OP_ERROR;
  readonly message: Node;

  constructor(loc: Location, message: Node, role: Role = NORMAL) {
    super(loc, role, 0);
    this.message = message;
  }
}

/** A local variable of a `local` expression or an object. */
export interface Binding {
  readonly name: string;
  readonly body: Node;
}

export class LocalNode extends BaseNode {
  readonly op = OP_LOCAL;
  readonly bindings: readonly Binding[];
  readonly body: Node;
  /** The environment the variables live in, and the slot of the first one. Set by the resolver. */
  layout: Layout | undefined = undefined;
  base = 0;
  /** Whether evaluating the node has to create that environment. */
  ownsLayout = false;

  constructor(loc: Location, bindings: readonly Binding[], body: Node, role: Role = NORMAL) {
    super(loc, role, 0);
    this.bindings = bindings;
    this.body = body;
  }
}

/** `:` keeps the visibility of an inherited field, `::` hides the field, `:::` makes it visible. */
export type Visibility = typeof INHERIT | typeof HIDDEN | typeof VISIBLE;
export const INHERIT = 0;
export const HIDDEN = 1;
export const VISIBLE = 2;

export interface ObjectField {
  readonly name: Node;
  readonly visibility: Visibility;
  /** `+:`, which combines the field with the inherited one. */
  readonly plus: boolean;
  readonly body: Node;
}

export class ObjectNode extends BaseNode {
  readonly op = OP_OBJECT;
  readonly fields: readonly ObjectField[];
  readonly locals: readonly Binding[];
  readonly asserts: readonly Node[];
  /** The environment of the field bodies. Its first variables are the locals. Set by the resolver. */
  layout: Layout | undefined = undefined;
  /** The fields when all names are known in advance and unique. */
  readonly shape: ObjectShape | undefined;
  /** What each field contributes to an object, in source order. */
  readonly templates: readonly FieldTemplate[];

  constructor(
    loc: Location,
    fields: readonly ObjectField[],
    locals: readonly Binding[],
    asserts: readonly Node[],
    templates: readonly FieldTemplate[],
    shape: ObjectShape | undefined,
  ) {
    super(loc, NORMAL, 0);
    this.fields = fields;
    this.locals = locals;
    this.asserts = asserts;
    this.templates = templates;
    this.shape = shape;
  }
}

export interface Parameter {
  readonly name: string;
  readonly defaultValue: Node | undefined;
  /** Position in the environment of the function. Equal to the index unless a name is repeated. */
  readonly slot: number;
}

export class FunctionNode extends BaseNode {
  readonly op = OP_FUNCTION;
  readonly parameters: readonly Parameter[];
  readonly body: Node;
  /** True when every parameter has its own slot and no default value. */
  readonly simple: boolean;
  /** The environment of the body. Its first variables are the parameters. Set by the resolver. */
  layout: Layout | undefined = undefined;

  constructor(
    loc: Location,
    parameters: readonly { name: string; defaultValue: Node | undefined }[],
    body: Node,
    role: Role = NORMAL,
  ) {
    super(loc, role, 0);
    const slots = new Map<string, number>();
    this.parameters = parameters.map(({ name, defaultValue }) => {
      const slot = slots.get(name) ?? slots.size;
      slots.set(name, slot);
      return { name, defaultValue, slot };
    });
    this.body = body;
    this.simple = slots.size === parameters.length && parameters.every((p) => p.defaultValue === undefined);
  }
}

export interface NamedArgument {
  readonly name: string;
  readonly value: Node;
}

export class ApplyNode extends BaseNode {
  readonly op = OP_APPLY;
  readonly target: Node;
  readonly positional: readonly Node[];
  readonly named: readonly NamedArgument[];
  readonly tailstrict: boolean;
  /** Whether the call is the last thing its function does. Set by the resolver. */
  tail = false;

  constructor(
    loc: Location,
    target: Node,
    positional: readonly Node[],
    named: readonly NamedArgument[],
    tailstrict: boolean,
    role: Role = NORMAL,
  ) {
    super(loc, role, 0);
    this.target = target;
    this.positional = positional;
    this.named = named;
    this.tailstrict = tailstrict;
  }
}

export type ImportKind = 'import' | 'importstr' | 'importbin';

export class ImportNode extends BaseNode {
  readonly op = OP_IMPORT;
  readonly kind: ImportKind;
  readonly path: string;

  constructor(loc: Location, kind: ImportKind, path: string) {
    super(loc, NORMAL, 0);
    this.kind = kind;
    this.path = path;
  }
}

/** The body of an element of `std.makeArray`: a call of the function with the index. Created at run time. */
export class ElementNode extends BaseNode {
  readonly op = OP_ELEMENT;
  readonly callee: JFunction;
  readonly index: number;

  constructor(callee: JFunction, index: number) {
    super('', SYNTHETIC, 0);
    this.callee = callee;
    this.index = index;
  }
}

export type Node =
  | LiteralNode
  | VarNode
  | IndexNode
  | ApplyNode
  | BinaryNode
  | ConditionalNode
  | SelfNode
  | LocalNode
  | ObjectNode
  | ArrayNode
  | FunctionNode
  | LogicalNode
  | UnaryNode
  | SuperIndexNode
  | InSuperNode
  | ErrorNode
  | ImportNode
  | ElementNode
  | OverflowNode;

/** The value of a literal string node. */
export function literalString(node: Node): string | undefined {
  return node.op === OP_LITERAL && typeof node.value === 'string' ? node.value : undefined;
}
