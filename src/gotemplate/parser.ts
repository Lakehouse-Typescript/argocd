/** Builds the syntax trees of a template; follows `text/template/parse/parse.go`. */

import { ArgoError } from '../errors.ts';
import { describeToken, Lexer, type Token, type TokenKind } from './lexer.ts';
import {
  type BranchNode,
  type CommandNode,
  isEmptyTree,
  type ListNode,
  type Node,
  type NumberNode,
  nodeText,
  type Operand,
  type PipeNode,
  type Source,
} from './nodes.ts';
import { numberError, parseFloat64, parseInt64, parseUint, quote, unquote, unquoteChar } from './strconv.ts';
import { floatToInt64, GoComplex } from './values.ts';

/**
 * How deeply parentheses may nest, and how deeply `if`, `with`, `range` and `define` may. Go allows 10,000
 * parentheses, and 1,000 on platforms with small stacks, which is what a JavaScript engine is.
 */
const MAX_NESTING = 1000;

/** The definitions of a template by name. */
export type Trees = Map<string, ListNode>;

const OPERANDS: ReadonlySet<TokenKind> = new Set<TokenKind>([
  'bool',
  'char constant',
  'complex',
  'dot',
  'field',
  'identifier',
  'number',
  'nil',
  'raw string',
  'string',
  'variable',
  'left paren',
]);

/** What the parsers of one text share. */
interface Shared {
  readonly source: Source;
  readonly lexer: Lexer;
  readonly trees: Trees;
  readonly isFunction: (name: string) => boolean;
  /** How many control structures are open. */
  nesting: number;
}

/** Parses `source` into `trees`. Throws `TEMPLATE_FAILED` with Go's message. */
export function parse(
  source: Source,
  isFunction: (name: string) => boolean,
  trees: Trees = new Map(),
): Trees {
  const lexer = new Lexer(source.text, source.leftDelimiter, source.rightDelimiter, isFunction);
  new Parser({ source, lexer, trees, isFunction, nesting: 0 }).parseText();
  return trees;
}

/** Parses one definition. Nested definitions get a parser of their own on the same lexer. */
class Parser {
  readonly #shared: Shared;
  /** The tokens read ahead; `#tokens[0]` is always the last one the lexer returned. */
  readonly #tokens: [Token, Token, Token];
  #peeked = 0;
  #variables: string[] = ['$'];
  #actionLine = 0;
  #rangeDepth = 0;
  #parens = 0;

  constructor(shared: Shared) {
    const none: Token = { kind: 'error', pos: 0, text: '', line: 0 };
    this.#shared = shared;
    this.#tokens = [none, none, none];
  }

  #next(): Token {
    if (this.#peeked > 0) this.#peeked--;
    else this.#tokens[0] = this.#shared.lexer.next();
    return this.#tokens[this.#peeked]!;
  }

  #backup(): void {
    this.#peeked++;
  }

  #peek(): Token {
    const token = this.#next();
    this.#backup();
    return token;
  }

  #nextNonSpace(): Token {
    for (;;) {
      const token = this.#next();
      if (token.kind !== 'space') return token;
    }
  }

  #peekNonSpace(): Token {
    const token = this.#nextNonSpace();
    this.#backup();
    return token;
  }

  #fail(message: string): never {
    const { name } = this.#shared.source;
    throw new ArgoError('TEMPLATE_FAILED', `template: ${name}:${this.#tokens[0].line}: ${message}`);
  }

  #unexpected(token: Token, context: string): never {
    if (token.kind !== 'error') this.#fail(`unexpected ${describeToken(token)} in ${context}`);
    let extra = '';
    if (this.#actionLine !== 0 && this.#actionLine !== token.line) {
      extra = ` in action started at ${this.#shared.source.name}:${this.#actionLine}`;
      if (token.text.endsWith(' action')) extra = extra.slice(' in action'.length);
    }
    this.#fail(token.text + extra);
  }

  #expect(kind: TokenKind, context: string): Token {
    const token = this.#nextNonSpace();
    if (token.kind !== kind) this.#unexpected(token, context);
    return token;
  }

  #define(name: string, tree: ListNode): void {
    const { trees } = this.#shared;
    const existing = trees.get(name);
    if (existing === undefined || isEmptyTree(existing)) trees.set(name, tree);
    else if (!isEmptyTree(tree)) this.#fail(`template: multiple definition of template ${quote(name)}`);
  }

  /** The top level of the text. */
  parseText(): void {
    const nodes: Node[] = [];
    const { pos } = this.#peek();
    while (this.#peek().kind !== 'eof') {
      if (this.#peek().kind === 'left delimiter') {
        const delimiter = this.#next();
        if (this.#nextNonSpace().kind === 'define') {
          new Parser(this.#shared).parseDefinition();
          continue;
        }
        this.#tokens[1] = delimiter;
        this.#peeked = 2;
      }
      const node = this.#textOrAction();
      if (node.kind === 'end' || node.kind === 'else') this.#fail(`unexpected ${this.#show(node)}`);
      nodes.push(node);
    }
    this.#define(this.#shared.source.name, { kind: 'list', pos, nodes });
  }

  #show(node: Node): string {
    return nodeText(node, this.#shared.source);
  }

  /** `{{define "name"}}...{{end}}`, after the word `define`. */
  parseDefinition(): void {
    const context = 'define clause';
    const token = this.#nextNonSpace();
    if (token.kind !== 'string' && token.kind !== 'raw string') this.#unexpected(token, context);
    const name = this.#unquote(token);
    this.#expect('right delimiter', context);
    this.#define(name, this.#body(context));
  }

  /** The content of a `define` or `block` up to its `{{end}}`. */
  #body(context: string): ListNode {
    const { list, end } = this.#itemList();
    if (end.kind !== 'end') this.#fail(`unexpected ${this.#show(end)} in ${context}`);
    return list;
  }

  #unquote(token: Token): string {
    return unquote(token.text) ?? this.#fail('invalid syntax');
  }

  #itemList(): { list: ListNode; end: Node } {
    if (++this.#shared.nesting > MAX_NESTING) this.#fail('max expression depth exceeded');
    const nodes: Node[] = [];
    const { pos } = this.#peekNonSpace();
    while (this.#peekNonSpace().kind !== 'eof') {
      const node = this.#textOrAction();
      if (node.kind === 'end' || node.kind === 'else') {
        this.#shared.nesting--;
        return { list: { kind: 'list', pos, nodes }, end: node };
      }
      nodes.push(node);
    }
    this.#fail('unexpected EOF');
  }

  #textOrAction(): Node {
    const token = this.#nextNonSpace();
    if (token.kind === 'text') return { kind: 'text', pos: token.pos, text: token.text };
    if (token.kind !== 'left delimiter') this.#unexpected(token, 'input');
    this.#actionLine = token.line;
    const node = this.#action();
    this.#actionLine = 0;
    return node;
  }

  #action(): Node {
    const token = this.#nextNonSpace();
    switch (token.kind) {
      case 'block':
        return this.#block();
      case 'break':
      case 'continue': {
        const next = this.#nextNonSpace();
        if (next.kind !== 'right delimiter') this.#unexpected(next, `{{${token.kind}}}`);
        if (this.#rangeDepth === 0) this.#fail(`{{${token.kind}}} outside {{range}}`);
        return { kind: token.kind, pos: token.pos };
      }
      case 'else': {
        const next = this.#peekNonSpace();
        if (next.kind === 'if' || next.kind === 'with') return { kind: 'else', pos: next.pos };
        return { kind: 'else', pos: this.#expect('right delimiter', 'else').pos };
      }
      case 'end':
        return { kind: 'end', pos: this.#expect('right delimiter', 'end').pos };
      case 'if':
      case 'range':
      case 'with':
        return this.#control(token.kind);
      case 'template':
        return this.#template();
      default:
    }
    this.#backup();
    const { pos } = this.#peek();
    return { kind: 'action', pos, pipe: this.#pipeline('command', 'right delimiter') };
  }

  #control(kind: BranchNode['kind']): BranchNode {
    const outer = this.#variables.length;
    const pipe = this.#pipeline(kind, 'right delimiter');
    if (kind === 'range') this.#rangeDepth++;
    const { list, end } = this.#itemList();
    if (kind === 'range') this.#rangeDepth--;
    let elseList: ListNode | undefined;
    if (end.kind === 'else') {
      if (kind !== 'range' && this.#peek().kind === kind) {
        this.#next();
        if (++this.#shared.nesting > MAX_NESTING) this.#fail('max expression depth exceeded');
        elseList = { kind: 'list', pos: end.pos, nodes: [this.#control(kind)] };
        this.#shared.nesting--;
      } else {
        const rest = this.#itemList();
        if (rest.end.kind !== 'end') this.#fail(`expected end; found ${this.#show(rest.end)}`);
        elseList = rest.list;
      }
    }
    this.#variables.length = outer;
    return { kind, pos: pipe.pos, pipe, list, elseList };
  }

  #templateName(token: Token, context: string): string {
    if (token.kind !== 'string' && token.kind !== 'raw string') this.#unexpected(token, context);
    return this.#unquote(token);
  }

  #block(): Node {
    const context = 'block clause';
    const token = this.#nextNonSpace();
    const name = this.#templateName(token, context);
    const pipe = this.#pipeline(context, 'right delimiter');
    const inner = new Parser(this.#shared);
    const { list, end } = inner.#itemList();
    if (end.kind !== 'end') this.#fail(`unexpected ${this.#show(end)} in ${context}`);
    inner.#define(name, list);
    return { kind: 'template', pos: token.pos, name, pipe };
  }

  #template(): Node {
    const context = 'template clause';
    const token = this.#nextNonSpace();
    const name = this.#templateName(token, context);
    let pipe: PipeNode | undefined;
    if (this.#nextNonSpace().kind !== 'right delimiter') {
      this.#backup();
      pipe = this.#pipeline(context, 'right delimiter');
    }
    return { kind: 'template', pos: token.pos, name, pipe };
  }

  /** `$x := ...`, `$x = ...` or, for range, `$i, $x := ...`. */
  #declarations(context: string): { names: string[]; isAssign: boolean } {
    const names: string[] = [];
    for (;;) {
      const variable = this.#peekNonSpace();
      if (variable.kind !== 'variable') return { names, isAssign: false };
      this.#next();
      const after = this.#peek();
      const next = this.#peekNonSpace();
      if (next.kind === 'assign' || next.kind === 'declare') {
        this.#nextNonSpace();
        names.push(variable.text);
        this.#variables.push(variable.text);
        return { names, isAssign: next.kind === 'assign' };
      }
      if (next.kind === 'char' && next.text === ',') {
        this.#nextNonSpace();
        names.push(variable.text);
        this.#variables.push(variable.text);
        if (context === 'range' && names.length < 2) {
          const { kind } = this.#peekNonSpace();
          if (kind === 'variable' || kind === 'right delimiter' || kind === 'right paren') continue;
          this.#fail('range can only initialize variables');
        }
        this.#fail(`too many declarations in ${context}`);
      }
      if (after.kind === 'space') {
        this.#tokens[1] = after;
        this.#tokens[2] = variable;
        this.#peeked = 3;
      } else {
        this.#tokens[1] = variable;
        this.#peeked = 2;
      }
      return { names, isAssign: false };
    }
  }

  #pipeline(context: string, end: TokenKind): PipeNode {
    const { pos } = this.#peekNonSpace();
    const { names, isAssign } = this.#declarations(context);
    const commands: CommandNode[] = [];
    for (;;) {
      const token = this.#nextNonSpace();
      if (token.kind === end) break;
      if (!OPERANDS.has(token.kind)) this.#unexpected(token, context);
      this.#backup();
      commands.push(this.#command());
    }
    if (commands.length === 0) this.#fail(`missing value for ${context}`);
    commands.slice(1).forEach((command, i) => {
      if (['bool', 'dot', 'nil', 'number', 'string'].includes(command.args[0]!.kind)) {
        this.#fail(`non executable command in pipeline stage ${i + 2}`);
      }
    });
    return { kind: 'pipe', pos, isAssign, variables: names, commands };
  }

  #command(): CommandNode {
    const { pos } = this.#peekNonSpace();
    const args: Operand[] = [];
    for (;;) {
      this.#peekNonSpace();
      const operand = this.#operand();
      if (operand !== undefined) args.push(operand);
      const token = this.#next();
      if (token.kind === 'space') continue;
      if (token.kind === 'right delimiter' || token.kind === 'right paren') this.#backup();
      else if (token.kind !== 'pipe') this.#unexpected(token, 'operand');
      break;
    }
    if (args.length === 0) this.#fail('empty command');
    return { kind: 'command', pos, args };
  }

  #operand(): Operand | undefined {
    const node = this.#term();
    if (node === undefined || this.#peek().kind !== 'field') return node;
    const { pos } = this.#peek();
    const path: string[] = [];
    while (this.#peek().kind === 'field') path.push(this.#next().text.slice(1));
    switch (node.kind) {
      case 'field':
      case 'variable':
        return { kind: node.kind, pos, path: [...node.path, ...path] };
      case 'bool':
      case 'string':
      case 'number':
      case 'nil':
      case 'dot':
        return this.#fail(`unexpected . after term ${quote(this.#show(node))}`);
      default:
        return { kind: 'chain', pos, node, path };
    }
  }

  #term(): Operand | undefined {
    const token = this.#nextNonSpace();
    const { pos, text } = token;
    switch (token.kind) {
      case 'identifier':
        if (!this.#shared.isFunction(text)) this.#fail(`function ${quote(text)} not defined`);
        return { kind: 'identifier', pos, name: text };
      case 'dot':
        return { kind: 'dot', pos };
      case 'nil':
        return { kind: 'nil', pos };
      case 'variable':
        if (!this.#variables.includes(text)) this.#fail(`undefined variable ${quote(text)}`);
        return { kind: 'variable', pos, path: [text] };
      case 'field':
        return { kind: 'field', pos, path: [text.slice(1)] };
      case 'bool':
        return { kind: 'bool', pos, value: text === 'true' };
      case 'char constant':
      case 'complex':
      case 'number': {
        const number = parseNumber(token);
        return typeof number === 'string' ? this.#fail(number) : number;
      }
      case 'left paren': {
        if (++this.#parens > MAX_NESTING) this.#fail('max expression depth exceeded');
        const pipe = this.#pipeline('parenthesized pipeline', 'right paren');
        this.#parens--;
        return pipe;
      }
      case 'string':
      case 'raw string':
        return { kind: 'string', pos, quoted: text, value: this.#unquote(token) };
      default:
        this.#backup();
        return undefined;
    }
  }
}

const isInt64 = (value: number): boolean => Number(floatToInt64(value)) === value;
const isUint64 = (value: number): boolean => Number.isInteger(value) && value >= 0 && value < 2 ** 64;

/** The integer values of a floating-point constant. */
function wholeValues(value: number): { int: bigint | undefined; uint: bigint | undefined } {
  return {
    int: isInt64(value) ? floatToInt64(value) : undefined,
    uint: isUint64(value) ? BigInt(value) : undefined,
  };
}

/** The value of a numeric constant, or the message of the error in it. */
function parseNumber(token: Token): NumberNode | string {
  const { pos, text } = token;
  const node = (value: Partial<NumberNode>): NumberNode => ({
    kind: 'number',
    pos,
    text,
    int: undefined,
    uint: undefined,
    float: undefined,
    complex: undefined,
    ...value,
  });
  if (token.kind === 'char constant') {
    const char = unquoteChar(text, 1, "'");
    if (char === undefined) return 'invalid syntax';
    if (text.slice(char.next) !== "'") return `malformed character constant: ${text}`;
    const code = BigInt(char.rune);
    return node({ int: code, uint: code, float: char.rune });
  }
  const complex = (real: number, imaginary: number): NumberNode => {
    const value = new GoComplex(real, imaginary);
    return node({ complex: value, ...(imaginary === 0 ? { float: real, ...wholeValues(real) } : {}) });
  };
  if (token.kind === 'complex') {
    const parts = /^(.*[^eEpP])([+-].*)i$/s.exec(text);
    if (parts === null || parts[1]!.endsWith('i')) return 'syntax error scanning complex number';
    const real = parseFloat64(parts[1]!);
    if (real.error !== undefined) return numberError('ParseFloat', parts[1]!, real.error);
    const imaginary = parseFloat64(parts[2]!);
    if (imaginary.error !== undefined) return numberError('ParseFloat', parts[2]!, imaginary.error);
    return complex(real.value, imaginary.value);
  }
  if (text.endsWith('i')) {
    const imaginary = parseFloat64(text.slice(0, -1));
    if (imaginary.error === undefined) return complex(0, imaginary.value);
  }
  const unsigned = parseUint(text, 0);
  const signed = parseInt64(text, 0);
  const uint =
    unsigned.error === undefined
      ? unsigned.value
      : signed.error === undefined && signed.value === 0n
        ? 0n
        : undefined;
  if (signed.error === undefined) return node({ int: signed.value, uint, float: Number(signed.value) });
  if (uint !== undefined) return node({ uint, float: Number(uint) });
  const float = parseFloat64(text);
  if (float.error !== undefined) return `illegal number syntax: ${quote(text)}`;
  if (!/[.eEpP]/.test(text)) return `integer overflow: ${quote(text)}`;
  return node({ float: float.value, ...wholeValues(float.value) });
}
