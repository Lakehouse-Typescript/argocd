/** The syntax tree. The optimizer replaces parts of it, so nodes are mutable until the program is built. */
import type { Nature } from './types.ts';
import type { Int } from './values.ts';

interface Base {
  /** Offset into the source in code points. */
  at: number;
  /** What the checker found out about the value; absent when nothing was checked. */
  nature?: Nature | undefined;
}

export interface BuiltinNode extends Base {
  kind: 'builtin';
  name: string;
  args: Node[];
  /** Set by the optimizer: `find` fails when nothing is found. */
  throws?: boolean;
  /** Set by the optimizer: what `filter` and `find` make of an item that matches. */
  map?: Node | undefined;
  /** Set by the optimizer: `count` may stop at this number. */
  threshold?: number;
}

export interface MemberNode extends Base {
  kind: 'member';
  node: Node;
  property: Node;
  isOptional: boolean;
  /** True when it is called. */
  isMethod: boolean;
}

export interface BinaryNode extends Base {
  kind: 'binary';
  operator: string;
  left: Node;
  right: Node;
}

export type Node =
  | (Base & { kind: 'nil' })
  | (Base & { kind: 'identifier'; name: string })
  | (Base & { kind: 'integer'; value: Int })
  | (Base & { kind: 'float'; value: number })
  | (Base & { kind: 'bool'; value: boolean })
  | (Base & { kind: 'string'; value: string })
  | (Base & { kind: 'bytes'; value: Uint8Array })
  /** A value the optimizer computed. */
  | (Base & { kind: 'constant'; value: unknown })
  | (Base & { kind: 'unary'; operator: string; node: Node })
  | BinaryNode
  /** Ends the reach of the `?.` inside: when one finds nil, the whole chain is nil. */
  | (Base & { kind: 'chain'; node: Node })
  | MemberNode
  | (Base & { kind: 'slice'; node: Node; from: Node | undefined; to: Node | undefined })
  | (Base & { kind: 'call'; callee: Node; args: Node[] })
  | BuiltinNode
  | (Base & { kind: 'predicate'; node: Node })
  /** `#`, `#index` or `#acc`. */
  | (Base & { kind: 'pointer'; name: string })
  | (Base & { kind: 'conditional'; condition: Node; consequent: Node; alternate: Node })
  | (Base & { kind: 'let'; name: string; value: Node; body: Node })
  | (Base & { kind: 'sequence'; nodes: Node[] })
  | (Base & { kind: 'array'; nodes: Node[] })
  | (Base & { kind: 'map'; pairs: { key: Node; value: Node }[] });

/** Calls `visit` for every direct child and puts what it returns in the child's place. */
export function replaceChildren(node: Node, visit: (child: Node) => Node): void {
  switch (node.kind) {
    case 'unary':
    case 'chain':
    case 'predicate':
      node.node = visit(node.node);
      return;
    case 'binary':
      node.left = visit(node.left);
      node.right = visit(node.right);
      return;
    case 'member':
      node.node = visit(node.node);
      node.property = visit(node.property);
      return;
    case 'slice':
      node.node = visit(node.node);
      if (node.from !== undefined) node.from = visit(node.from);
      if (node.to !== undefined) node.to = visit(node.to);
      return;
    case 'call':
      node.callee = visit(node.callee);
      node.args = node.args.map(visit);
      return;
    case 'builtin':
      node.args = node.args.map(visit);
      return;
    case 'let':
      node.value = visit(node.value);
      node.body = visit(node.body);
      return;
    case 'sequence':
    case 'array':
      node.nodes = node.nodes.map(visit);
      return;
    case 'conditional':
      node.condition = visit(node.condition);
      node.consequent = visit(node.consequent);
      node.alternate = visit(node.alternate);
      return;
    case 'map':
      for (const pair of node.pairs) {
        pair.key = visit(pair.key);
        pair.value = visit(pair.value);
      }
      return;
  }
}
