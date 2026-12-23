/**
 * Static checks and name resolution.
 *
 * Reports unknown variables and misplaced `self` and `super`, gives every variable a place in the runtime
 * environments, finds calls in tail position, and names the context of every node for stack traces. It visits
 * the nodes in the order in which go-jsonnet reports errors, with an explicit stack.
 */
import {
  type Binding,
  DETACHED,
  type Layout,
  NORMAL,
  type Node,
  OP_AND,
  OP_APPLY,
  OP_ARRAY,
  OP_BINARY,
  OP_CONDITIONAL,
  OP_ELEMENT,
  OP_ERROR,
  OP_FUNCTION,
  OP_IMPORT,
  OP_IN_SUPER,
  OP_INDEX,
  OP_LITERAL,
  OP_LOCAL,
  OP_OBJECT,
  OP_OR,
  OP_OVERFLOW,
  OP_SELF,
  OP_SUPER_INDEX,
  OP_UNARY,
  OP_VAR,
  THUNK,
  TRANSPARENT,
} from './ast.ts';
import { JsonnetError } from './errors.ts';
import { type Charge, type Location, Span } from './source.ts';

/** Variables that become visible together. */
interface Scope {
  readonly parent: Scope | undefined;
  readonly names: ReadonlyMap<string, number>;
  readonly layout: Layout;
}

interface Position {
  readonly scope: Scope;
  /** The environment the node is evaluated in. */
  readonly layout: Layout;
  /** Whether the node is evaluated at most once per environment, so that its locals can live there. */
  readonly ownsLayout: boolean;
  readonly tail: boolean;
  readonly inObject: boolean;
  /** The context of the surrounding code. Undefined in code that the desugaring has made up. */
  readonly context: string | undefined;
  /** The variable the node is bound to. */
  readonly bind: string;
}

const ANONYMOUS = 'anonymous';

/** The names every program can use, in the order of the cells of the outermost environment. */
export const ROOT_VARIABLES = ['std', '$std'] as const;

/**
 * Resolves a program in place. The result is the layout of its outermost environment, which starts with
 * {@link ROOT_VARIABLES}. Throws a `static` {@link JsonnetError}.
 */
export function resolve(root: Node, charge: Charge): Layout {
  const layout: Layout = { parent: undefined, depth: 0, size: ROOT_VARIABLES.length };
  const names = new Map(ROOT_VARIABLES.map((name, slot) => [name as string, slot]));
  const scope: Scope = { parent: undefined, names, layout };
  const start: Position = {
    scope,
    layout,
    ownsLayout: true,
    tail: true,
    inObject: false,
    context: '$',
    bind: ANONYMOUS,
  };
  const pending: { node: Node; position: Position }[] = [{ node: root, position: start }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    charge(1);
    const children = visit(next.node, next.position);
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
  }
  return layout;
}

function fail(reason: string, loc: Location): never {
  throw new JsonnetError('static', reason, { location: loc instanceof Span ? loc : undefined });
}

function childLayout(parent: Layout, size: number): Layout {
  return { parent, depth: parent.depth + 1, size };
}

function bindingNames(bindings: readonly { name: string }[], base: number): Map<string, number> {
  return new Map(bindings.map(({ name }, i) => [name, base + i]));
}

/** Handles one node and returns its children in the order in which they are checked. */
function visit(node: Node, outer: Position): { node: Node; position: Position }[] {
  let { context } = outer;
  if (node.placement === DETACHED) context = undefined;
  else if (node.placement === THUNK && context !== undefined) context = `thunk from <${context}>`;
  const bind = node.anonymous ? ANONYMOUS : outer.bind;
  const isNormal = node.role === NORMAL;
  if (isNormal) node.context = context;

  const { scope, layout, inObject } = outer;
  /** Evaluated as a part of this node. */
  const direct: Position = {
    ...outer,
    tail: false,
    context,
    bind: node.role === TRANSPARENT ? bind : ANONYMOUS,
  };
  /** Evaluated as the last part of this node. */
  const last: Position = { ...direct, tail: outer.tail };
  /** Evaluated later, in the same environment. */
  const later: Position = { ...direct, tail: true, ownsLayout: false };

  switch (node.op) {
    case OP_LITERAL:
    case OP_OVERFLOW:
    case OP_IMPORT:
    case OP_ELEMENT:
      return [];
    case OP_VAR: {
      for (let from: Scope | undefined = scope; from !== undefined; from = from.parent) {
        const slot = from.names.get(node.name);
        if (slot === undefined) continue;
        node.slot = slot;
        node.hops = layout.depth - from.layout.depth;
        return [];
      }
      return fail(`Unknown variable: ${node.name}`, node.loc);
    }
    case OP_SELF:
      if (!inObject) fail("Can't use self outside of an object.", node.loc);
      return [];
    case OP_SUPER_INDEX:
    case OP_IN_SUPER:
      if (!inObject) fail("Can't use super outside of an object.", node.loc);
      return [{ node: node.index, position: direct }];
    case OP_INDEX:
      return [
        { node: node.target, position: direct },
        { node: node.index, position: direct },
      ];
    case OP_APPLY:
      node.tail = outer.tail;
      return [
        { node: node.target, position: direct },
        ...node.positional.map((argument) => ({ node: argument, position: later })),
        ...node.named.map((argument) => ({ node: argument.value, position: later })),
      ];
    case OP_ARRAY:
      return node.elements.map((element) => ({ node: element, position: later }));
    case OP_AND:
    case OP_OR:
    case OP_BINARY:
      return [
        { node: node.left, position: direct },
        { node: node.right, position: last },
      ];
    case OP_UNARY:
      return [{ node: node.operand, position: last }];
    case OP_CONDITIONAL:
      return [
        { node: node.condition, position: direct },
        { node: node.whenTrue, position: last },
        { node: node.whenFalse, position: last },
      ];
    case OP_ERROR:
      return [{ node: node.message, position: direct }];
    case OP_FUNCTION: {
      const slots = new Map(node.parameters.map(({ name, slot }) => [name, slot]));
      const own = childLayout(layout, slots.size);
      node.layout = own;
      const body: Position = {
        scope: { parent: scope, names: slots, layout: own },
        layout: own,
        ownsLayout: true,
        tail: true,
        inObject,
        context: isNormal && context !== undefined ? `function <${bind}>` : context,
        bind: node.role === TRANSPARENT ? bind : ANONYMOUS,
      };
      const defaults: Position = { ...body, ownsLayout: false };
      return [
        ...node.parameters.flatMap(({ defaultValue }) =>
          defaultValue === undefined ? [] : [{ node: defaultValue, position: defaults }],
        ),
        { node: node.body, position: body },
      ];
    }
    case OP_LOCAL: {
      node.ownsLayout = !outer.ownsLayout;
      const own = node.ownsLayout ? childLayout(layout, 0) : layout;
      node.layout = own;
      node.base = own.size;
      own.size += node.bindings.length;
      const inner: Position = {
        ...last,
        scope: { parent: scope, names: bindingNames(node.bindings, node.base), layout: own },
        layout: own,
        ownsLayout: true,
        bind,
      };
      return [...bindingBodies(node.bindings, inner, isNormal), { node: node.body, position: inner }];
    }
    case OP_OBJECT: {
      const own = childLayout(layout, node.locals.length);
      node.layout = own;
      const inner: Position = {
        scope: { parent: scope, names: bindingNames(node.locals, 0), layout: own },
        layout: own,
        ownsLayout: false,
        tail: true,
        inObject: true,
        context: context === undefined ? undefined : `object <${bind}>`,
        bind: ANONYMOUS,
      };
      return [
        ...node.locals.map((local) => ({ node: local.body, position: inner })),
        ...node.fields.map((field) => ({ node: field.body, position: inner })),
        ...node.asserts.map((assert) => ({ node: assert, position: inner })),
        ...node.fields.map((field) => ({ node: field.name, position: direct })),
      ];
    }
  }
}

/** The bodies of the variables of a `local` expression. */
function bindingBodies(
  bindings: readonly Binding[],
  inner: Position,
  named: boolean,
): { node: Node; position: Position }[] {
  const { context } = inner;
  return bindings.map(({ name, body }) => ({
    node: body,
    position: {
      ...inner,
      ownsLayout: false,
      tail: true,
      context: named && context !== undefined ? `thunk <${name}> from <${context}>` : context,
      bind: named ? name : ANONYMOUS,
    },
  }));
}
