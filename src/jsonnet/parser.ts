/**
 * Parses Jsonnet into the nodes that the machine executes.
 *
 * The grammar, the error messages and the desugaring follow go-jsonnet, including the places where it is more
 * lenient or stricter than the language specification.
 */
import {
  ApplyNode,
  ArrayNode,
  BinaryNode,
  type BinaryOperator,
  type Binding,
  ConditionalNode,
  DETACHED,
  ErrorNode,
  FunctionNode,
  HIDDEN,
  ImportNode,
  INHERIT,
  IndexNode,
  InSuperNode,
  LiteralNode,
  LocalNode,
  LogicalNode,
  literalString,
  type NamedArgument,
  type Node,
  type ObjectField,
  ObjectNode,
  OP_AND,
  OP_OR,
  OverflowNode,
  type Role,
  SelfNode,
  SuperIndexNode,
  SYNTHETIC,
  THUNK,
  TRANSPARENT,
  UnaryNode,
  type UnaryOperator,
  VarNode,
  VISIBLE,
  type Visibility,
} from './ast.ts';
import { JsonnetError } from './errors.ts';
import { describeKind, describeToken, lex, type Token, type TokenKind } from './lexer.ts';
import { type Charge, type SourceFile, Span } from './source.ts';
import { wellFormed } from './text.ts';
import { type FieldTemplate, makeField, ObjectShape } from './values.ts';

/**
 * Expressions may be nested this deep. Chains such as `local ...; local ...;` do not count. The parser is
 * recursive, and objects within objects overflow the default stack of Node at about 850 levels.
 */
const MAX_NESTING = 500;

const UNARY = 4;
const COMPARISON = 8;
const LOWEST = 16;

/** Precedence of the binary operators; smaller binds tighter. */
const PRECEDENCE: ReadonlyMap<string, number> = new Map([
  ['*', 5],
  ['/', 5],
  ['%', 5],
  ['+', 6],
  ['-', 6],
  ['<<', 7],
  ['>>', 7],
  ['>', COMPARISON],
  ['>=', COMPARISON],
  ['<', COMPARISON],
  ['<=', COMPARISON],
  ['==', 9],
  ['!=', 9],
  ['&', 10],
  ['^', 11],
  ['|', 12],
  ['&&', 13],
  ['||', 14],
]);

const VISIBILITIES: ReadonlyMap<string, Visibility> = new Map([
  [':', INHERIT],
  ['::', HIDDEN],
  [':::', VISIBLE],
]);

/** One `for` with the `if`s behind it. */
interface ForSpec {
  readonly variable: string;
  readonly array: Node;
  readonly conditions: Node[];
}

type RawParameter = { name: string; defaultValue: Node | undefined };

/** Parses a file. Throws a `static` {@link JsonnetError} with the message of go-jsonnet. */
export function parse(file: SourceFile, charge: Charge): Node {
  return new Parser(file, charge).program();
}

function isString(kind: TokenKind): boolean {
  return kind.includes('STRING_');
}

function thunk(node: Node): Node {
  node.placement = THUNK;
  return node;
}

function anonymous(node: Node): Node {
  node.anonymous = true;
  return node;
}

class Parser {
  private readonly file: SourceFile;
  private readonly charge: Charge;
  private readonly tokens: Token[];
  private position = 0;
  private depth = 0;
  /** Number of objects around the current position. */
  private objectLevel = 0;
  /** Where the expression that was parsed last ends. Not always the end of its node, see parentheses. */
  private end = 0;
  /** A `$` outside of any object. Reported when the rest of the file turns out to be fine. */
  private strayDollar: Token | undefined;

  constructor(file: SourceFile, charge: Charge) {
    this.file = file;
    this.charge = charge;
    this.tokens = lex(file, charge);
  }

  program(): Node {
    const node = this.expression(LOWEST);
    const next = this.peek();
    if (next.kind !== 'end of file') this.fail(`Did not expect: ${describeToken(next)}`, next);
    if (this.strayDollar !== undefined) this.fail('No top-level object found.', this.strayDollar);
    return node;
  }

  // Tokens

  private peek(): Token {
    return this.tokens[this.position]!;
  }

  private pop(): Token {
    // The last token is never consumed by a construct that goes on, so there is always a next one.
    return this.tokens[Math.min(this.position++, this.tokens.length - 1)]!;
  }

  private peekOperator(operator: string): boolean {
    const token = this.peek();
    return token.kind === 'OPERATOR' && token.data === operator;
  }

  private popIf(kind: TokenKind): boolean {
    if (this.peek().kind !== kind) return false;
    this.position++;
    return true;
  }

  private expect(kind: TokenKind, context = ''): Token {
    const token = this.pop();
    if (token.kind === kind) return token;
    this.fail(`Expected token ${describeKind(kind)} but got ${describeToken(token)}${context}`, token);
  }

  private expectOperator(operator: string): void {
    const token = this.pop();
    if (token.kind === 'OPERATOR' && token.data === operator) return;
    this.fail(`Expected operator ${operator} but got ${describeToken(token)}`, token);
  }

  private span(begin: number, end: number): Span {
    return new Span(this.file, begin, end);
  }

  private fail(reason: string, at: { begin: number; end: number }): never {
    throw new JsonnetError('static', reason, { location: this.span(at.begin, at.end) });
  }

  // Expressions

  /** Parses an expression whose operators bind at least as tight as `precedence`. */
  private expression(precedence: number): Node {
    this.charge(4);
    if (++this.depth > MAX_NESTING) {
      this.fail(`Expressions are nested more than ${MAX_NESTING} levels deep`, this.peek());
    }
    // `local`, `assert`, `else` and so on extend as far as possible. The part in front is kept here until the
    // rest has been parsed, so that long chains do not need a deep call stack.
    const prefixes: ((rest: Node, span: Span) => Node)[] = [];
    const begins: number[] = [];
    let level = precedence;
    let node: Node | undefined;
    while (node === undefined) {
      const begin = this.peek();
      begins.push(begin.begin);
      switch (begin.kind) {
        case 'local':
          this.position++;
          prefixes.push(this.localPrefix());
          break;
        case 'assert':
          this.position++;
          prefixes.push(this.assertPrefix());
          break;
        case 'error':
          this.position++;
          prefixes.push((message, span) => new ErrorNode(span, message));
          break;
        case 'function':
          this.position++;
          prefixes.push(this.functionPrefix());
          break;
        case 'if': {
          this.position++;
          const condition = this.expression(LOWEST);
          this.expect('then');
          const whenTrue = this.expression(LOWEST);
          if (this.popIf('else')) {
            prefixes.push((rest, span) => new ConditionalNode(span, condition, whenTrue, rest));
          } else {
            const nothing = new LiteralNode('', null, SYNTHETIC);
            node = new ConditionalNode(this.span(begin.begin, this.end), condition, whenTrue, nothing);
          }
          break;
        }
        case 'import':
        case 'importstr':
        case 'importbin':
          node = this.importExpression(begin.kind);
          break;
        default:
          node = this.binary(level);
      }
      level = LOWEST;
    }
    for (let i = prefixes.length - 1; i >= 0; i--) {
      node = prefixes[i]!(node, this.span(begins[i]!, this.end));
    }
    this.depth--;
    return node;
  }

  private localPrefix(): (rest: Node, span: Span) => Node {
    const bindings: Binding[] = [];
    const names = new Set<string>();
    for (;;) {
      const name = this.expect('IDENTIFIER');
      if (names.has(name.data)) this.fail(`Duplicate local var: ${name.data}`, name);
      names.add(name.data);
      const parameters = this.popIf('(') ? this.parameters('function parameter') : undefined;
      this.expectOperator('=');
      let body = this.expression(LOWEST);
      if (parameters !== undefined)
        body = new FunctionNode(this.span(name.begin, this.end), parameters, body);
      bindings.push({ name: name.data, body });
      const delimiter = this.pop();
      if (delimiter.kind === ';') return (rest, span) => new LocalNode(span, bindings, rest);
      if (delimiter.kind !== ',') this.fail(`Expected , or ; but got ${describeToken(delimiter)}`, delimiter);
    }
  }

  private assertPrefix(): (rest: Node, span: Span) => Node {
    const condition = this.expression(LOWEST);
    let message: Node = new LiteralNode('', 'Assertion failed', SYNTHETIC);
    if (this.peekOperator(':')) {
      this.position++;
      message = this.expression(LOWEST);
    }
    this.expect(';');
    return (rest, span) =>
      new ConditionalNode('', condition, rest, new ErrorNode(span, message, SYNTHETIC), SYNTHETIC);
  }

  private functionPrefix(): (rest: Node, span: Span) => Node {
    const next = this.pop();
    if (next.kind !== '(') this.fail(`Expected ( but got ${describeToken(next)}`, next);
    const parameters = this.parameters('function parameter');
    return (body, span) => new FunctionNode(span, parameters, body);
  }

  private importExpression(kind: 'import' | 'importstr' | 'importbin'): Node {
    const begin = this.pop();
    const file = this.peek();
    const position = this.position;
    const path = literalString(this.expression(LOWEST));
    const operand = { begin: file.begin, end: this.end };
    // Only a bare literal is allowed, not even parentheses.
    if (path === undefined || this.position !== position + 1) {
      this.fail('Computed imports are not allowed', operand);
    }
    if (file.kind === 'STRING_BLOCK') this.fail('Block string literals not allowed in imports', operand);
    return new ImportNode(this.span(begin.begin, this.end), kind, path);
  }

  private binary(precedence: number): Node {
    const begin = this.peek().begin;
    let left = this.unary();
    // `x in super` ends an operand without looking for operators that bind tighter, so they cannot follow.
    let tightest = 0;
    for (;;) {
      const token = this.peek();
      const { kind, data } = token;
      let level: number | undefined;
      if (kind === 'in') {
        level = COMPARISON;
      } else if (kind === 'OPERATOR' && data !== ':' && data !== '::') {
        level = PRECEDENCE.get(data);
        if (level === undefined) this.fail(`Not a binary operator: ${data}`, token);
      } else {
        return left;
      }
      if (level > precedence || level < tightest) return left;
      tightest = level;
      this.position++;
      if (kind === 'in' && this.peek().kind === 'super') {
        this.end = this.pop().end;
        left = new InSuperNode(this.span(begin, this.end), left);
        continue;
      }
      const right = this.expression(level - 1);
      const span = this.span(begin, this.end);
      if (kind === 'in') left = this.libraryCall(span, 'objectHasAll', [right, left]);
      else if (data === '%') left = this.libraryCall(span, 'mod', [left, right]);
      else if (data === '&&') left = new LogicalNode(span, OP_AND, left, right);
      else if (data === '||') left = new LogicalNode(span, OP_OR, left, right);
      else left = new BinaryNode(span, data as BinaryOperator, left, right);
    }
  }

  /** `$std.name(arguments)`, where `$std` cannot be shadowed by the user. */
  private libraryCall(span: Span, name: string, parameters: Node[], role: Role = SYNTHETIC): Node {
    const library = new VarNode('', '$std', SYNTHETIC);
    const target = new IndexNode('', library, new LiteralNode('', name, SYNTHETIC), SYNTHETIC);
    return new ApplyNode(span, target, parameters, [], false, role);
  }

  private unary(): Node {
    const token = this.peek();
    if (token.kind !== 'OPERATOR') return this.postfix();
    if (!['!', '~', '+', '-'].includes(token.data)) this.fail(`Not a unary operator: ${token.data}`, token);
    this.position++;
    const operand = this.expression(UNARY);
    return new UnaryNode(this.span(token.begin, this.end), token.data as UnaryOperator, operand);
  }

  /** A terminal with any number of field accesses, indices, calls and `{...}` behind it. */
  private postfix(): Node {
    const begin = this.peek().begin;
    let node = this.terminal();
    for (;;) {
      switch (this.peek().kind) {
        case '.': {
          this.position++;
          const name = this.expect('IDENTIFIER');
          this.end = name.end;
          node.placement = DETACHED;
          node = new IndexNode(this.span(begin, this.end), node, new LiteralNode('', name.data, SYNTHETIC));
          break;
        }
        case '[':
          this.position++;
          node = this.subscript(begin, node);
          break;
        case '(': {
          this.position++;
          const { positional, named, end } = this.arguments();
          const tailstrict = this.popIf('tailstrict');
          this.end = end;
          node = new ApplyNode(this.span(begin, end), node, positional, named, tailstrict);
          break;
        }
        case '{': {
          const object = this.object(this.pop());
          node = new BinaryNode(this.span(begin, this.end), '+', node, object);
          break;
        }
        default:
          return node;
      }
    }
  }

  /** An index or a slice. The opening bracket has been consumed. */
  private subscript(begin: number, target: Node): Node {
    const parts: (Node | undefined)[] = [undefined, undefined, undefined];
    let colons = 0;
    let last = this.peek();
    let ready = true;
    while (colons < 3) {
      const next = this.peek();
      if (next.kind === ']') {
        last = this.pop();
        break;
      }
      // Like go-jsonnet this also takes a string that consists of colons for a separator.
      if (next.data === ':' || next.data === '::') {
        last = this.pop();
        colons += next.data.length;
        ready = true;
      } else if (ready) {
        parts[colons] = this.expression(LOWEST);
        ready = false;
      } else {
        this.fail(`Expected token "]" but got ${describeToken(next)}`, next);
      }
    }
    if (colons > 2) this.fail('Invalid slice: too many colons', last);
    if (colons === 0 && ready) this.fail('ast.Index requires an expression', last);
    this.end = last.end;
    const span = this.span(begin, last.end);
    if (colons === 0) return new IndexNode(span, target, parts[0]!);
    const [from, to, step] = parts.map((part) => part ?? new LiteralNode('', null, SYNTHETIC));
    step!.placement = DETACHED;
    return this.libraryCall(span, 'slice', [target, from!, to!, step!]);
  }

  private arguments(): { positional: Node[]; named: NamedArgument[]; end: number } {
    const positional: Node[] = [];
    const named: NamedArgument[] = [];
    let separated = true;
    for (;;) {
      const next = this.peek();
      if (next.kind === ')') return { positional, named, end: this.pop().end };
      if (!separated)
        this.fail(`Expected a comma before next function argument, got ${describeToken(next)}`, next);
      const equals = this.tokens[this.position + 1];
      const isNamed = next.kind === 'IDENTIFIER' && equals?.kind === 'OPERATOR' && equals.data === '=';
      if (isNamed) this.position += 2;
      const value = thunk(this.expression(LOWEST));
      separated = this.popIf(',');
      if (isNamed) named.push({ name: next.data, value });
      else if (named.length > 0) this.fail('Positional argument after a named argument is not allowed', next);
      else positional.push(value);
    }
  }

  /** Parameters including the closing parenthesis. */
  private parameters(description: string): RawParameter[] {
    const parameters: RawParameter[] = [];
    let separated = true;
    for (;;) {
      const next = this.peek();
      if (this.popIf(')')) return parameters;
      if (!separated)
        this.fail(`Expected a comma before next ${description}, got ${describeToken(next)}`, next);
      const name = this.expect('IDENTIFIER', ' while parsing parameter').data;
      let defaultValue: Node | undefined;
      if (this.peekOperator('=')) {
        this.position++;
        defaultValue = this.expression(LOWEST);
      }
      parameters.push({ name, defaultValue });
      separated = this.popIf(',');
    }
  }

  private terminal(): Node {
    const token = this.pop();
    const span = this.span(token.begin, token.end);
    this.end = token.end;
    switch (token.kind) {
      case '{':
        return this.object(token);
      case '[':
        return this.array(token);
      case '(': {
        const inner = this.expression(LOWEST);
        this.end = this.expect(')').end;
        return anonymous(inner);
      }
      case 'NUMBER': {
        const value = Number(token.data);
        return Number.isFinite(value) ? new LiteralNode(span, value) : new OverflowNode(span);
      }
      case 'false':
        return new LiteralNode(span, false);
      case 'true':
        return new LiteralNode(span, true);
      case 'null':
        return new LiteralNode(span, null);
      case '$':
        if (this.objectLevel === 0) this.strayDollar ??= token;
        return new VarNode(span, '$');
      case 'IDENTIFIER':
        return new VarNode(span, token.data);
      case 'self':
        return new SelfNode(span);
      case 'super':
        return this.superIndex(token, span);
      case 'end of file':
        return this.fail('Unexpected end of file', token);
      default:
        if (isString(token.kind)) return new LiteralNode(span, this.stringValue(token));
        this.fail(`Unexpected: ${describeToken(token)} while parsing terminal`, token);
    }
  }

  /** The location of the result is only the word `super`, and so is the end for the surrounding expression. */
  private superIndex(token: Token, span: Span): Node {
    const next = this.pop();
    let index: Node;
    if (next.kind === '.') {
      index = new LiteralNode('', this.expect('IDENTIFIER').data, SYNTHETIC);
    } else if (next.kind === '[') {
      index = this.expression(LOWEST);
      this.expect(']');
    } else {
      this.fail('Expected . or [ after super', token);
    }
    this.end = token.end;
    return new SuperIndexNode(span, index);
  }

  private stringValue(token: Token): string {
    if (token.kind !== 'STRING_DOUBLE' && token.kind !== 'STRING_SINGLE') return wellFormed(token.data);
    if (!token.data.includes('\\')) return wellFormed(token.data);
    return unescapeString(token.data, (reason) => {
      // go-jsonnet wraps the error, which already has a location, into another one.
      this.fail(`${this.span(token.begin, token.end)} ${reason}`, token);
    });
  }

  // Arrays and objects

  private array(open: Token): Node {
    const elements: Node[] = [];
    let separated = true;
    for (;;) {
      const next = this.peek();
      if (next.kind === ']') {
        this.end = this.pop().end;
        return new ArrayNode(this.span(open.begin, this.end), elements);
      }
      if (next.kind === 'for' && elements.length === 1) {
        this.position++;
        const { specs, end } = this.comprehension(']');
        this.end = end;
        const body = new ArrayNode('', elements, SYNTHETIC);
        return this.expandComprehension(this.span(open.begin, end), body, specs, SYNTHETIC);
      }
      if (!separated) this.fail('Expected a comma before next array element', next);
      elements.push(thunk(this.expression(LOWEST)));
      separated = this.popIf(',');
    }
  }

  /** The `for` and `if` parts including the closing bracket. The first `for` has been consumed. */
  private comprehension(close: ']' | '}'): { specs: ForSpec[]; end: number } {
    const specs: ForSpec[] = [];
    for (;;) {
      const variable = this.expect('IDENTIFIER').data;
      this.expect('in');
      const array = anonymous(this.expression(LOWEST));
      const conditions: Node[] = [];
      let next = this.pop();
      for (; next.kind === 'if'; next = this.pop()) conditions.push(anonymous(this.expression(LOWEST)));
      specs.push({ variable, array, conditions });
      if (next.kind === close) return { specs, end: next.end };
      if (next.kind !== 'for') {
        const expected = describeKind(close);
        this.fail(`Expected for, if or ${expected} after for clause, got: ${describeToken(next)}`, next);
      }
    }
  }

  /** Turns `[x for a in A if C for b in B]` into nested calls of `$std['$flatMapArray']`. */
  private expandComprehension(span: Span, inside: Node, specs: ForSpec[], role: Role): Node {
    let result = inside;
    for (const { variable, array, conditions } of specs.toReversed()) {
      const [first, ...others] = conditions;
      if (first !== undefined) {
        const condition = others.reduce(
          (all, next) => new LogicalNode('', OP_AND, all, next, SYNTHETIC),
          first,
        );
        result = new ConditionalNode('', condition, result, new ArrayNode('', [], SYNTHETIC), role);
      }
      const callback = new FunctionNode('', [{ name: variable, defaultValue: undefined }], result, role);
      result = this.libraryCall(span, '$flatMapArray', [callback, array], role);
    }
    return result;
  }

  /** An object or object comprehension. The opening brace has been consumed. */
  private object(open: Token): Node {
    const isOutermost = this.objectLevel === 0;
    const fields: ObjectField[] = [];
    const locals: Binding[] = [];
    const asserts: Node[] = [];
    const fieldNames = new Set<string>();
    let hasComputedName = false;
    let separated = true;
    for (;;) {
      const next = this.pop();
      if (next.kind === '}' || next.kind === 'for') {
        // The outermost object is what `$` refers to.
        if (isOutermost) locals.push({ name: '$', body: new SelfNode('', SYNTHETIC) });
        if (next.kind === '}') {
          this.end = next.end;
          return makeObjectNode(this.span(open.begin, next.end), fields, locals, asserts);
        }
        if (asserts.length > 0) this.fail('Object comprehension cannot have asserts', next);
        const [field, other] = fields;
        if (field === undefined || other !== undefined) {
          this.fail('Object comprehension can only have one field', next);
        }
        if (field.visibility !== INHERIT) this.fail('Object comprehensions cannot have hidden fields', next);
        if (!hasComputedName) this.fail('Object comprehensions can only have [e] fields', next);
        return this.objectComprehension(open, field, locals);
      }
      if (!separated) this.fail('Expected a comma before next field', next);
      if (next.kind === 'local') {
        this.objectLocal(locals);
      } else if (next.kind === 'assert') {
        asserts.push(this.objectAssert(next));
      } else if (next.kind === '[' || next.kind === 'IDENTIFIER' || isString(next.kind)) {
        hasComputedName ||= next.kind === '[';
        fields.push(this.objectField(next, fieldNames));
      } else {
        this.fail(`Unexpected: ${describeToken(next)} while parsing field definition`, next);
      }
      separated = this.popIf(',');
    }
  }

  private objectComprehension(open: Token, field: ObjectField, locals: Binding[]): Node {
    const { specs, end } = this.comprehension('}');
    this.end = end;
    const span = this.span(open.begin, end);
    // The fields are merged into one object, which cannot have separate locals for each field. So the locals
    // move into the field.
    const body = locals.length === 0 ? field.body : new LocalNode('', locals, field.body, SYNTHETIC);
    const object = makeObjectNode(span, [{ ...field, body }], [], []);
    const array = this.expandComprehension(
      span,
      new ArrayNode('', [object], TRANSPARENT),
      specs,
      TRANSPARENT,
    );
    return this.libraryCall(span, '$objectFlatMerge', [array], TRANSPARENT);
  }

  /** Parses something that is evaluated with the current object as `self`. */
  private member(): Node {
    this.objectLevel++;
    const node = this.expression(LOWEST);
    this.objectLevel--;
    return node;
  }

  private memberParameters(description: string): RawParameter[] | undefined {
    if (!this.popIf('(')) return undefined;
    this.objectLevel++;
    const parameters = this.parameters(description);
    this.objectLevel--;
    return parameters;
  }

  private objectField(next: Token, names: Set<string>): ObjectField {
    let name: Node;
    if (next.kind === '[') {
      name = this.expression(LOWEST);
      this.expect(']');
    } else if (next.kind === 'IDENTIFIER') {
      name = new LiteralNode('', next.data, SYNTHETIC);
    } else {
      name = new LiteralNode(this.span(next.begin, next.end), this.stringValue(next));
    }
    const parameters = this.memberParameters('method parameter');
    const operator = this.expect('OPERATOR');
    const plus = operator.data.startsWith('+');
    const visibility = VISIBILITIES.get(plus ? operator.data.slice(1) : operator.data);
    if (visibility === undefined) {
      this.fail(`Expected one of :, ::, :::, +:, +::, +:::, got: ${operator.data}`, operator);
    }
    if (plus && parameters !== undefined) {
      this.fail(`Cannot use +: syntax sugar in a method: ${next.data}`, next);
    }
    if (next.kind !== '[') {
      if (names.has(next.data)) this.fail(`Duplicate field: ${next.data}`, next);
      names.add(next.data);
    }
    const body = this.member();
    return {
      name,
      visibility,
      plus,
      body: parameters === undefined ? body : new FunctionNode('', parameters, body),
    };
  }

  private objectLocal(locals: Binding[]): void {
    const name = this.expect('IDENTIFIER');
    if (locals.some((local) => local.name === name.data))
      this.fail(`Duplicate local var: ${name.data}`, name);
    const parameters = this.memberParameters('function parameter');
    this.expectOperator('=');
    const body = this.member();
    locals.push({
      name: name.data,
      body: parameters === undefined ? body : new FunctionNode('', parameters, body),
    });
  }

  private objectAssert(begin: Token): Node {
    const condition = this.member();
    let message: Node = new LiteralNode('', 'Object assertion failed.', SYNTHETIC);
    if (this.peekOperator(':')) {
      this.position++;
      message = this.member();
    }
    const span = this.span(begin.begin, this.end);
    const failure = new ErrorNode(span, message, SYNTHETIC);
    return new ConditionalNode(span, condition, new LiteralNode('', true, SYNTHETIC), failure, SYNTHETIC);
  }
}

function makeObjectNode(
  span: Span,
  fields: readonly ObjectField[],
  locals: readonly Binding[],
  asserts: readonly Node[],
): ObjectNode {
  const templates = fields.map((field, slot) => makeField(field.body, field.visibility, field.plus, slot));
  const known = new Map<string, FieldTemplate>();
  fields.forEach((field, slot) => {
    const name = literalString(field.name);
    if (name !== undefined) known.set(name, templates[slot]!);
  });
  const shape = known.size === fields.length ? new ObjectShape(known) : undefined;
  return new ObjectNode(span, fields, locals, asserts, templates, shape);
}

const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

function unescapeString(text: string, fail: (reason: string) => never): string {
  const bytesLeft = (at: number): number => Buffer.byteLength(text.slice(at, at + 6), 'utf8');
  const codeUnit = (at: number, description: string): number => {
    const digits = text.slice(at, at + 4);
    if (/^[0-9a-fA-F]{4}$/.test(digits)) return Number.parseInt(digits, 16);
    // The message shows the first four bytes of the whole string, not the faulty escape.
    fail(`${description} was malformed: ${Buffer.from(text, 'utf8').toString('utf8', 0, 4)}`);
  };
  const parts: string[] = [];
  let start = 0;
  for (let at = text.indexOf('\\'); at !== -1; at = text.indexOf('\\', start)) {
    parts.push(text.slice(start, at));
    const code = text.codePointAt(at + 1);
    if (code === undefined) fail('Truncated escape sequence in string literal.');
    const character = String.fromCodePoint(code);
    const simple = SIMPLE_ESCAPES.get(character);
    if (simple !== undefined) {
      parts.push(simple);
      start = at + 2;
      continue;
    }
    if (character !== 'u') fail(`Unknown escape sequence in string literal: \\${character}`);
    if (bytesLeft(at + 2) < 4) fail('Truncated unicode escape sequence in string literal.');
    const unit = codeUnit(at + 2, 'Unicode escape sequence');
    start = at + 6;
    if (unit < 0xd800 || unit > 0xdfff) {
      parts.push(String.fromCharCode(unit));
      continue;
    }
    if (bytesLeft(start) < 6) fail('Truncated unicode surrogate pair escape sequence in string literal.');
    if (!text.startsWith('\\u', start)) {
      fail('Unicode surrogate pair escape sequence missing low surrogate in string literal.');
    }
    const low = codeUnit(start + 2, 'Unicode low surrogate escape sequence');
    const isPair = unit < 0xdc00 && low >= 0xdc00 && low <= 0xdfff;
    parts.push(isPair ? String.fromCharCode(unit, low) : '\ufffd');
    start += 6;
  }
  parts.push(text.slice(start));
  return wellFormed(parts.join(''));
}
