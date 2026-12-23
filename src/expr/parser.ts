/** Parses an expression into a tree, with the grammar and the errors of expr-lang. */
import { quote } from '../jq/go-strings.ts';
import type { Node } from './ast.ts';
import { Failure } from './errors.ts';
import { describeToken, isValidIdentifier, Lexer, NEGATABLE, type Token, type TokenKind } from './lexer.ts';
import { BUILTIN_NAMES } from './signatures.ts';
import { type Int, int } from './values.ts';

const UNARY = new Map([
  ['not', 50],
  ['!', 50],
  ['-', 90],
  ['+', 90],
]);

const COALESCE = '??';

const BINARY = new Map([
  ['|', 0],
  ['or', 10],
  ['||', 10],
  ['and', 15],
  ['&&', 15],
  ['==', 20],
  ['!=', 20],
  ['<', 20],
  ['>', 20],
  ['>=', 20],
  ['<=', 20],
  ['in', 20],
  ['matches', 20],
  ['contains', 20],
  ['startsWith', 20],
  ['endsWith', 20],
  ['..', 25],
  ['+', 30],
  ['-', 30],
  ['*', 60],
  ['/', 60],
  ['%', 60],
  ['**', 100],
  ['^', 100],
  [COALESCE, 500],
]);

const RIGHT_ASSOCIATIVE = new Set(['**', '^']);
const COMPARISONS = new Set(['<', '>', '>=', '<=']);

/** Built-in functions whose second argument is a predicate. */
const PREDICATE_BUILTINS = new Set([
  'all',
  'none',
  'any',
  'one',
  'filter',
  'map',
  'count',
  'sum',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'groupBy',
  'sortBy',
  'reduce',
]);
/** Those that also work without it. */
const OPTIONAL_PREDICATE = new Set(['count', 'sum']);
/** Those with a third argument, which may be left out. */
const THREE_ARGUMENTS = new Set(['sortBy', 'reduce']);

/** Nested deeper, the recursion of later passes could overflow the stack. */
const MAX_DEPTH = 500;

/** Parses `source`. Throws a {@link Failure} at the first error. */
export function parse(source: string, maxNodes: number): Node {
  return new Parser(source, maxNodes).parse();
}

class Parser {
  private readonly lexer: Lexer;
  private readonly maxNodes: number;
  private current: Token = { kind: 'EOF', value: '', at: 0 };
  /** A token after `current` that was read already. */
  private stashed: Token | undefined;
  private nodeCount = 0;
  private depth = 0;
  /** How many predicates enclose the current token. `#` and `.field` mean something only inside of one. */
  private predicateDepth = 0;

  constructor(source: string, maxNodes: number) {
    this.lexer = new Lexer(source);
    this.maxNodes = maxNodes;
  }

  parse(): Node {
    this.advance();
    const node = this.parseSequence();
    if (this.current.kind !== 'EOF') this.fail(`unexpected token ${describeToken(this.current)}`);
    return node;
  }

  private fail(message: string, token: Token = this.current): never {
    throw new Failure('syntax', message, token.at);
  }

  private advance(): void {
    const token = this.stashed ?? this.lexer.nextToken();
    this.stashed = undefined;
    if (token === undefined) this.fail('unexpected end of expression');
    this.current = token;
  }

  private is(kind: TokenKind, value: string): boolean {
    return this.current.kind === kind && this.current.value === value;
  }

  private expect(kind: TokenKind, value?: string): void {
    const isExpected = value === undefined ? this.current.kind === kind : this.is(kind, value);
    if (!isExpected) this.fail(`unexpected token ${describeToken(this.current)}`);
    this.advance();
  }

  /** Every node goes through here, so that their number stays limited. */
  private node<N extends Node>(node: N): N {
    this.nodeCount++;
    if (this.nodeCount > this.maxNodes) {
      const message = 'compilation failed: expression exceeds maximum allowed nodes';
      throw new Failure('budget', message, this.current.at);
    }
    return node;
  }

  private parseSequence(): Node {
    const first = this.parseExpression(0);
    const nodes = [first];
    while (this.is('Operator', ';')) {
      this.advance();
      if (this.current.kind === 'EOF') break;
      nodes.push(this.parseExpression(0));
    }
    return nodes.length === 1 ? first : this.node({ kind: 'sequence', nodes, at: first.at });
  }

  private parseExpression(precedence: number): Node {
    if (++this.depth > MAX_DEPTH) {
      throw new Failure('budget', 'compilation failed: expression is nested too deeply', this.current.at);
    }
    const node = this.parseOperators(precedence);
    this.depth--;
    return node;
  }

  private parseOperators(precedence: number): Node {
    if (precedence === 0 && this.is('Operator', 'let')) return this.parseLet();
    if (precedence === 0 && this.is('Operator', 'if')) return this.parseIf();

    let left = this.parsePrimary();
    let previous = '';
    while (this.current.kind === 'Operator') {
      const isNegated = this.current.value === 'not';
      if (isNegated && !this.skipNot(precedence)) break;
      const operator = this.current;
      const binding = BINARY.get(operator.value);
      if (binding === undefined || binding < precedence) break;
      this.advance();

      if (operator.value === '|') {
        const name = this.current;
        this.expect('Identifier');
        left = this.parseCall(name, [left]);
      } else if (previous === COALESCE && operator.value !== COALESCE) {
        this.fail(
          `Operator (${operator.value}) and coalesce expressions (??) cannot be mixed. ` +
            'Wrap either by parentheses.',
          operator,
        );
      } else if (COMPARISONS.has(operator.value)) {
        left = this.parseComparison(left, operator, binding);
      } else {
        const right = this.parseExpression(RIGHT_ASSOCIATIVE.has(operator.value) ? binding : binding + 1);
        left = this.node({ kind: 'binary', operator: operator.value, left, right, at: operator.at });
        if (isNegated) left = this.node({ kind: 'unary', operator: 'not', node: left, at: operator.at });
      }
      previous = operator.value;
    }
    return precedence === 0 ? this.parseTernary(left) : left;
  }

  /** Moves from `not` to the operator it negates. Stays there and returns false when that one binds too loosely. */
  private skipNot(precedence: number): boolean {
    const not = this.current;
    this.advance();
    const { value } = this.current;
    if (!NEGATABLE.has(value)) this.fail(`unexpected token ${describeToken(this.current)}`);
    if ((BINARY.get(value) as number) >= precedence) return true;
    this.stashed = this.current;
    this.current = not;
    return false;
  }

  /** `1 < a < 3` means `1 < a && a < 3`. */
  private parseComparison(first: Node, firstOperator: Token, precedence: number): Node {
    let left = first;
    let operator = firstOperator;
    let root: Node | undefined;
    for (;;) {
      const right = this.parseExpression(precedence + 1);
      const { value, at } = operator;
      const comparison = this.node<Node>({ kind: 'binary', operator: value, left, right, at });
      root =
        root === undefined
          ? comparison
          : this.node({ kind: 'binary', operator: '&&', left: root, right: comparison, at });
      if (this.current.kind !== 'Operator' || !COMPARISONS.has(this.current.value)) return root;
      left = right;
      operator = this.current;
      this.advance();
    }
  }

  private parseLet(): Node {
    this.advance();
    const { value: name, at } = this.current;
    this.expect('Identifier');
    this.expect('Operator', '=');
    const value = this.parseExpression(0);
    this.expect('Operator', ';');
    const body = this.parseSequence();
    return this.node({ kind: 'let', name, value, body, at });
  }

  private parseIf(): Node {
    this.advance();
    const condition = this.parseExpression(0);
    const consequent = this.parseBlock();
    this.expect('Operator', 'else');
    // An `else if` is an expression too; going through `parseExpression` limits how many can follow each other.
    const alternate = this.is('Operator', 'if') ? this.parseElseIf() : this.parseBlock();
    return { kind: 'conditional', condition, consequent, alternate, at: 0 };
  }

  private parseElseIf(): Node {
    if (++this.depth > MAX_DEPTH) this.fail('compilation failed: expression is nested too deeply');
    const node = this.parseIf();
    this.depth--;
    return node;
  }

  private parseBlock(): Node {
    this.expect('Bracket', '{');
    const node = this.parseSequence();
    this.expect('Bracket', '}');
    return node;
  }

  private parseTernary(first: Node): Node {
    let node = first;
    while (this.is('Operator', '?')) {
      this.advance();
      let consequent = node;
      if (!this.is('Operator', ':')) consequent = this.parseExpression(0);
      this.expect('Operator', ':');
      const alternate = this.parseExpression(0);
      node = this.node({ kind: 'conditional', condition: node, consequent, alternate, at: this.current.at });
    }
    return node;
  }

  private parsePrimary(): Node {
    const token = this.current;
    const binding = token.kind === 'Operator' ? UNARY.get(token.value) : undefined;
    if (binding !== undefined) {
      this.advance();
      const node = this.parseExpression(binding);
      return this.parsePostfix(this.node({ kind: 'unary', operator: token.value, node, at: token.at }));
    }
    if (this.is('Bracket', '(')) {
      this.advance();
      const node = this.parseSequence();
      this.expect('Bracket', ')');
      return this.parsePostfix(node);
    }
    if (this.predicateDepth > 0 && (this.is('Operator', '#') || this.is('Operator', '.'))) {
      let name = '';
      if (token.value === '#') {
        this.advance();
        if (this.current.kind === 'Identifier') {
          name = this.current.value;
          this.advance();
        }
      }
      // After a dot the field is read as if it followed `#`.
      return this.parsePostfix(this.node({ kind: 'pointer', name, at: token.at }));
    }
    if (this.is('Operator', '::')) {
      this.advance();
      const name = this.current;
      this.expect('Identifier');
      return this.parsePostfix(this.parseCall(name, []));
    }
    return this.parseSecondary();
  }

  private parseSecondary(): Node {
    const token = this.current;
    const { kind, value, at } = token;
    switch (kind) {
      case 'Identifier':
        this.advance();
        if (value === 'true' || value === 'false') {
          return this.node({ kind: 'bool', value: value === 'true', at });
        }
        if (value === 'nil') return this.node({ kind: 'nil', at });
        return this.parsePostfix(
          this.is('Bracket', '(')
            ? this.parseCall(token, [])
            : this.node({ kind: 'identifier', name: value, at }),
        );
      case 'Number':
        this.advance();
        return this.parseNumber(value, at);
      case 'String':
        this.advance();
        return this.parsePostfix(this.node({ kind: 'string', value, at }));
      case 'Bytes':
        this.advance();
        return this.parsePostfix(this.node({ kind: 'bytes', value: Buffer.from(value, 'latin1'), at }));
    }
    if (this.is('Bracket', '[')) return this.parsePostfix(this.parseArray());
    if (this.is('Bracket', '{')) return this.parsePostfix(this.parseMap());
    return this.fail(`unexpected token ${describeToken(token)}`);
  }

  private parseNumber(spelling: string, at: number): Node {
    const text = spelling.replaceAll('_', '');
    const lower = text.toLowerCase();
    if (!lower.startsWith('0x') && /[.e]/.test(lower)) {
      return this.node({ kind: 'float', value: this.readFloat(text), at });
    }
    const base = lower.slice(0, 2);
    const name = { '0x': 'hex', '0b': 'binary', '0o': 'octal' }[base] ?? 'integer';
    return this.node({ kind: 'integer', value: this.readInteger(text, name), at });
  }

  private readInteger(text: string, name: string): Int {
    const fail = (reason: string): never =>
      this.fail(`invalid ${name} literal: strconv.ParseInt: parsing ${quote(text)}: ${reason}`);
    if (!/^(?:\d+|0[xX][\da-fA-F]+|0[bB][01]+|0[oO][0-7]+)$/.test(text)) fail('invalid syntax');
    if (text.length > 1000) fail('value out of range');
    const value = BigInt(text);
    return value >= 2n ** 63n ? fail('value out of range') : int(value);
  }

  private readFloat(text: string): number {
    const fail = (reason: string): never =>
      this.fail(`invalid float literal: strconv.ParseFloat: parsing ${quote(text)}: ${reason}`);
    if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) fail('invalid syntax');
    const value = Number(text);
    return Number.isFinite(value) ? value : fail('value out of range');
  }

  /** Parses the arguments of a call. `first` holds the left side of a pipe. */
  private parseCall({ value: name, at }: Token, first: Node[]): Node {
    if (PREDICATE_BUILTINS.has(name)) {
      return this.node({ kind: 'builtin', name, args: this.parsePredicateArguments(name, first), at });
    }
    if (BUILTIN_NAMES.has(name)) {
      return this.node({ kind: 'builtin', name, args: this.parseArguments(first), at });
    }
    const callee = this.node({ kind: 'identifier', name, at });
    return this.node({ kind: 'call', callee, args: this.parseArguments(first), at });
  }

  private parseArguments(first: Node[]): Node[] {
    const args = [...first];
    this.expect('Bracket', '(');
    while (!this.is('Bracket', ')')) {
      if (args.length > first.length) this.expect('Operator', ',');
      if (this.is('Bracket', ')')) break;
      args.push(this.parseExpression(0));
    }
    this.expect('Bracket', ')');
    return args;
  }

  private parsePredicateArguments(name: string, first: Node[]): Node[] {
    const args = [...first];
    const count = THREE_ARGUMENTS.has(name) ? 3 : 2;
    this.expect('Bracket', '(');
    for (let i = first.length; i < count; i++) {
      if (this.is('Bracket', ')')) {
        if (i === 2 || (i === 1 && OPTIONAL_PREDICATE.has(name))) break;
        this.fail(`expected at least ${count - first.length} arguments`);
      }
      if (i > first.length) this.expect('Operator', ',');
      args.push(i === 1 ? this.parsePredicate() : this.parseExpression(0));
    }
    if (this.is('Operator', ',')) this.advance();
    this.expect('Bracket', ')');
    return args;
  }

  private parsePredicate(): Node {
    const { at } = this.current;
    this.predicateDepth++;
    let node: Node;
    if (this.is('Bracket', '{')) {
      node = this.parseBlock();
      this.predicateDepth--;
    } else {
      node = this.parseExpression(0);
      if (this.is('Operator', ';')) this.fail('wrap predicate with brackets { and }');
      this.predicateDepth--;
    }
    return this.node({ kind: 'predicate', node, at });
  }

  private parseArray(): Node {
    const { at } = this.current;
    const nodes: Node[] = [];
    this.advance();
    while (!this.is('Bracket', ']')) {
      if (nodes.length > 0) {
        this.expect('Operator', ',');
        if (this.is('Bracket', ']')) break;
      }
      nodes.push(this.parseExpression(0));
    }
    this.expect('Bracket', ']');
    return this.node({ kind: 'array', nodes, at });
  }

  private parseMap(): Node {
    const { at } = this.current;
    const pairs: { key: Node; value: Node }[] = [];
    this.advance();
    while (!this.is('Bracket', '}')) {
      if (pairs.length > 0) {
        this.expect('Operator', ',');
        if (this.is('Bracket', '}')) break;
        if (this.is('Operator', ',')) this.fail(`unexpected token ${describeToken(this.current)}`);
      }
      const key = this.parseKey();
      this.expect('Operator', ':');
      const value = this.parseExpression(0);
      // Counted like the node that expr-lang makes for a pair.
      this.node(value);
      pairs.push({ key, value });
    }
    this.expect('Bracket', '}');
    return this.node({ kind: 'map', pairs, at });
  }

  private parseKey(): Node {
    const { kind, value, at } = this.current;
    if (kind === 'Number' || kind === 'String' || kind === 'Identifier') {
      const key = this.node({ kind: 'string', value, at });
      this.advance();
      return key;
    }
    if (this.is('Bracket', '(')) return this.parseExpression(0);
    return this.fail(
      'a map key must be a quoted string, a number, a identifier, or an expression enclosed in parentheses ' +
        `(unexpected token ${describeToken(this.current)})`,
    );
  }

  /** Parses what follows a value: `.name`, `?.name`, `[index]`, `[from:to]` and calls of methods. */
  private parsePostfix(first: Node): Node {
    let node = first;
    for (;;) {
      if (this.current.kind !== 'Operator' && this.current.kind !== 'Bracket') return node;
      const isOptional = this.current.value === '?.';
      if (isOptional || this.current.value === '.') {
        this.advance();
        node =
          isOptional && this.is('Bracket', '[')
            ? this.parseIndex(node, true)
            : this.parseField(node, isOptional);
      } else if (this.current.value === '[') {
        node = this.parseIndex(node, false);
      } else {
        return node;
      }
    }
  }

  private parseField(node: Node, isOptional: boolean): Node {
    const { kind, value, at } = this.current;
    this.advance();
    // Operators such as `not` and `matches` are valid names too.
    if (kind !== 'Identifier' && (kind !== 'Operator' || !isValidIdentifier(value)))
      this.fail('expected name');
    const property = this.node({ kind: 'string', value, at });
    const isChain = node.kind === 'chain';
    const base = isChain ? node.node : node;
    const isMethod = this.is('Bracket', '(');
    const member = this.node<Node>({ kind: 'member', node: base, property, isOptional, isMethod, at });
    const result = isMethod
      ? this.node<Node>({ kind: 'call', callee: member, args: this.parseArguments([]), at })
      : member;
    return isChain || isOptional ? this.node({ kind: 'chain', node: result, at }) : result;
  }

  private parseIndex(node: Node, isOptional: boolean): Node {
    const { at } = this.current;
    this.advance();
    const from = this.is('Operator', ':') ? undefined : this.parseExpression(0);
    let result: Node;
    if (this.is('Operator', ':')) {
      this.advance();
      const to = this.is('Bracket', ']') ? undefined : this.parseExpression(0);
      result = this.node({ kind: 'slice', node, from, to, at });
    } else {
      const property = from as Node;
      result = this.node<Node>({ kind: 'member', node, property, isOptional, isMethod: false, at });
      if (isOptional) result = this.node({ kind: 'chain', node: result, at });
    }
    this.expect('Bracket', ']');
    return result;
  }
}
