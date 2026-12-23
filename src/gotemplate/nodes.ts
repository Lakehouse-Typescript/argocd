/** The syntax tree of a template, and its source form as Go prints it in error messages. */

import { quote } from './strconv.ts';
import { byteLength } from './text.ts';
import type { GoComplex } from './values.ts';

/** What all nodes of one `parseTemplate` call share. */
export interface Source {
  /** The name the text was parsed under; positions in error messages refer to it. */
  readonly name: string;
  readonly text: string;
  readonly leftDelimiter: string;
  readonly rightDelimiter: string;
}

interface At {
  /** Index into {@link Source.text}. */
  readonly pos: number;
}

export interface ListNode extends At {
  readonly kind: 'list';
  readonly nodes: readonly Node[];
}

export interface TextNode extends At {
  readonly kind: 'text';
  readonly text: string;
}

export interface ActionNode extends At {
  readonly kind: 'action';
  readonly pipe: PipeNode;
}

export interface BranchNode extends At {
  readonly kind: 'if' | 'range' | 'with';
  readonly pipe: PipeNode;
  readonly list: ListNode;
  readonly elseList: ListNode | undefined;
}

export interface JumpNode extends At {
  readonly kind: 'break' | 'continue';
}

/** `{{end}}` and `{{else}}`; they only exist while parsing. */
export interface MarkerNode extends At {
  readonly kind: 'end' | 'else';
}

export interface TemplateNode extends At {
  readonly kind: 'template';
  readonly name: string;
  readonly pipe: PipeNode | undefined;
}

export interface PipeNode extends At {
  readonly kind: 'pipe';
  readonly isAssign: boolean;
  /** The names of the variables it declares or assigns. */
  readonly variables: readonly string[];
  readonly commands: readonly CommandNode[];
}

export interface CommandNode extends At {
  readonly kind: 'command';
  /** Never empty. */
  readonly args: readonly Operand[];
}

export interface IdentifierNode extends At {
  readonly kind: 'identifier';
  readonly name: string;
}

export interface FieldNode extends At {
  readonly kind: 'field';
  readonly path: readonly string[];
}

export interface VariableNode extends At {
  readonly kind: 'variable';
  /** The name with its `$`, followed by the fields. */
  readonly path: readonly string[];
}

export interface ChainNode extends At {
  readonly kind: 'chain';
  readonly node: Operand;
  readonly path: readonly string[];
}

export interface DotNode extends At {
  readonly kind: 'dot';
}

export interface NilNode extends At {
  readonly kind: 'nil';
}

export interface BoolNode extends At {
  readonly kind: 'bool';
  readonly value: boolean;
}

export interface StringNode extends At {
  readonly kind: 'string';
  readonly quoted: string;
  readonly value: string;
}

/** A numeric constant, with its value in every type that can hold it. */
export interface NumberNode extends At {
  readonly kind: 'number';
  readonly text: string;
  readonly int: bigint | undefined;
  readonly uint: bigint | undefined;
  readonly float: number | undefined;
  readonly complex: GoComplex | undefined;
}

export type Operand =
  | IdentifierNode
  | FieldNode
  | VariableNode
  | ChainNode
  | DotNode
  | NilNode
  | BoolNode
  | StringNode
  | NumberNode
  | PipeNode;

export type Node =
  | ListNode
  | TextNode
  | ActionNode
  | BranchNode
  | JumpNode
  | MarkerNode
  | TemplateNode
  | CommandNode
  | Operand;

/** The source of a node in canonical spacing: Go's `Node.String()`. */
export function nodeText(node: Node, source: Source): string {
  const show = (n: Node): string => nodeText(n, source);
  const action = (body: string): string => source.leftDelimiter + body + source.rightDelimiter;
  switch (node.kind) {
    case 'list':
      return node.nodes.map(show).join('');
    case 'text':
      return node.text;
    case 'action':
      return action(show(node.pipe));
    case 'if':
    case 'range':
    case 'with': {
      const otherwise = node.elseList === undefined ? '' : action('else') + show(node.elseList);
      return action(`${node.kind} ${show(node.pipe)}`) + show(node.list) + otherwise + action('end');
    }
    case 'break':
    case 'continue':
    case 'end':
    case 'else':
      return action(node.kind);
    case 'template':
      return action(`template ${quote(node.name)}${node.pipe === undefined ? '' : ` ${show(node.pipe)}`}`);
    case 'pipe': {
      const commands = node.commands.map(show).join(' | ');
      if (node.variables.length === 0) return commands;
      return `${node.variables.join(', ')} ${node.isAssign ? '=' : ':='} ${commands}`;
    }
    case 'command':
      return node.args.map((arg) => (arg.kind === 'pipe' ? `(${show(arg)})` : show(arg))).join(' ');
    case 'identifier':
      return node.name;
    case 'field':
      return node.path.map((name) => `.${name}`).join('');
    case 'variable':
      return node.path.join('.');
    case 'chain': {
      const inner = node.node.kind === 'pipe' ? `(${show(node.node)})` : show(node.node);
      return inner + node.path.map((name) => `.${name}`).join('');
    }
    case 'dot':
      return '.';
    case 'nil':
      return 'nil';
    case 'bool':
      return String(node.value);
    case 'number':
      return node.text;
    case 'string':
      return node.quoted;
  }
}

/** The position of a node as `name:line:column`, the column counted in bytes from 0. */
export function nodeLocation(node: Node, source: Source): string {
  const before = source.text.slice(0, node.pos);
  const lineStart = before.lastIndexOf('\n') + 1;
  let line = 1;
  for (let i = before.indexOf('\n'); i >= 0; i = before.indexOf('\n', i + 1)) line++;
  return `${source.name}:${line}:${byteLength(before.slice(lineStart))}`;
}

/** True when a tree would print nothing but white space; such a definition never replaces another one. */
export function isEmptyTree(node: ListNode): boolean {
  return node.nodes.every((n) => (n.kind === 'text' ? /^[\s\u0085]*$/.test(n.text) : false));
}
