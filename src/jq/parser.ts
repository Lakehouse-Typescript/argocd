/** Parses jq source text. Accepts the same programs as gojq and reports the same offending token. */

import type {
  FuncDef,
  Import,
  Index,
  ObjectEntry,
  ObjectKey,
  Operator,
  Pattern,
  Program,
  Query,
  StringLiteral,
  Suffix,
  Term,
  TermBase,
} from './ast.ts';
import { termQuery } from './ast.ts';
import { JqError } from './errors.ts';
import { Lexer, type Token, type TokenType, unexpectedToken } from './lexer.ts';

type Associativity = 'left' | 'right' | 'none';

/** The compiler works on every prefix of a term, so its cost is quadratic in this. */
const MAX_SUFFIXES = 2000;

/** Binding strength of the operators inside an expression. `|` and `,` are weaker and handled apart. */
const OPERATORS = new Map<string, [precedence: number, Associativity]>([
  ['//', [3, 'right']],
  ...['=', '|=', '+=', '-=', '*=', '/=', '%=', '//='].map((op) => [op, [4, 'none']] as const),
  ['or', [5, 'left']],
  ['and', [6, 'left']],
  ...['==', '!=', '>', '<', '>=', '<='].map((op) => [op, [7, 'none']] as const),
  ['+', [8, 'left']],
  ['-', [8, 'left']],
  ['*', [9, 'left']],
  ['/', [9, 'left']],
  ['%', [9, 'left']],
] as [string, [number, Associativity]][]);

const LOWEST_OPERATOR = 3;

class Parser {
  private readonly lexer: Lexer;
  private lookahead: Token | undefined;

  constructor(source: string) {
    this.lexer = new Lexer(source);
  }

  parseProgram(): Program {
    if (this.accept('keyword', 'module')) {
      this.skipConstantObject();
      this.expectSymbol(';');
    }
    const imports: Import[] = [];
    while (this.is('keyword', 'import') || this.is('keyword', 'include')) imports.push(this.parseImport());
    const defs: FuncDef[] = [];
    while (this.is('keyword', 'def')) defs.push(this.parseFuncDef());
    let query: Query;
    if (defs.length > 0 && this.peek().type === 'eof') {
      query = { defs, body: { kind: 'empty' } };
    } else if (this.peek().type === 'eof') {
      query = { defs: [], body: { kind: 'empty' } };
    } else {
      query = this.parseQuery();
      query.defs.unshift(...defs);
    }
    if (this.peek().type !== 'eof') throw unexpectedToken(this.peek());
    return { imports, query };
  }

  // Tokens. The next token is read only when it is looked at, because the end of an interpolation changes how
  // the lexer reads what follows.

  private peek(): Token {
    this.lookahead ??= this.lexer.next();
    return this.lookahead;
  }

  private advance(): Token {
    const current = this.peek();
    this.lookahead = undefined;
    return current;
  }

  private is(type: TokenType, text?: string): boolean {
    const next = this.peek();
    return next.type === type && (text === undefined || next.text === text);
  }

  private accept(type: TokenType, text?: string): boolean {
    if (!this.is(type, text)) return false;
    this.advance();
    return true;
  }

  private expect(type: TokenType, text?: string): Token {
    if (!this.is(type, text)) throw unexpectedToken(this.peek());
    return this.advance();
  }

  private isSymbol(text: string): boolean {
    return this.is('symbol', text);
  }

  private acceptSymbol(text: string): boolean {
    return this.accept('symbol', text);
  }

  private expectSymbol(text: string): void {
    this.expect('symbol', text);
  }

  private expectKeyword(text: string): void {
    this.expect('keyword', text);
  }

  // Statements.

  private parseImport(): Import {
    const isImport = this.advance().text === 'import';
    const path = this.expect('string').value;
    if (isImport) {
      this.expectKeyword('as');
      if (!this.accept('ident')) this.expect('variable');
    }
    if (this.isSymbol('{')) this.skipConstantObject();
    this.expectSymbol(';');
    return { path };
  }

  private skipConstantObject(): void {
    this.expectSymbol('{');
    if (this.acceptSymbol('}')) return;
    do {
      if (!this.accept('ident') && !this.accept('keyword')) this.expect('string');
      this.expectSymbol(':');
      this.skipConstant();
    } while (this.acceptSymbol(',') && !this.isSymbol('}'));
    this.expectSymbol('}');
  }

  private skipConstant(): void {
    if (this.isSymbol('{')) {
      this.skipConstantObject();
    } else if (this.acceptSymbol('[')) {
      if (this.acceptSymbol(']')) return;
      do this.skipConstant();
      while (this.acceptSymbol(','));
      this.expectSymbol(']');
    } else if (!this.accept('number') && !this.accept('string')) {
      if (!this.accept('keyword', 'null') && !this.accept('keyword', 'true')) this.expect('keyword', 'false');
    }
  }

  private parseFuncDef(): FuncDef {
    this.expectKeyword('def');
    const name = this.expect('ident').text;
    const params: string[] = [];
    if (this.acceptSymbol('(')) {
      do params.push((this.is('ident') ? this.advance() : this.expect('variable')).text);
      while (this.acceptSymbol(';'));
      this.expectSymbol(')');
    }
    this.expectSymbol(':');
    const body = this.parseQuery();
    this.expectSymbol(';');
    return { name, params, body };
  }

  // Queries.

  /** Parses a query with pipes and commas. `|` binds weakest and to the right, `,` to the left. */
  private parseQuery(): Query {
    let left = this.parseCommaOperand();
    while (this.acceptSymbol(',')) {
      left = binary(',', left, this.parseCommaOperand());
    }
    return this.acceptSymbol('|') ? binary('|', left, this.parseQuery()) : left;
  }

  /** Parses what stands between commas. Definitions, labels and bindings extend as far right as possible. */
  private parseCommaOperand(): Query {
    if (this.is('keyword', 'def')) {
      const def = this.parseFuncDef();
      const query = this.parseQuery();
      query.defs.unshift(def);
      return query;
    }
    if (this.accept('keyword', 'label')) {
      const name = this.expect('variable').text;
      this.expectSymbol('|');
      return termQuery({ kind: 'label', name, body: this.parseQuery() });
    }
    const left = this.parseExpression(LOWEST_OPERATOR);
    if (!this.accept('keyword', 'as')) return left;
    const patterns = [this.parsePattern()];
    while (this.acceptSymbol('?//')) patterns.push(this.parsePattern());
    this.expectSymbol('|');
    return { defs: [], body: { kind: 'bind', left, patterns, right: this.parseQuery() } };
  }

  private parseExpression(minimum: number): Query {
    let left: Query = { defs: [], body: { kind: 'term', term: this.parseTerm() } };
    /** Precedence of the comparison or assignment just read, which cannot be chained. */
    let unchainable = 0;
    for (;;) {
      const next = this.peek();
      const operator =
        next.type === 'symbol' || next.type === 'keyword' ? OPERATORS.get(next.text) : undefined;
      if (operator === undefined || operator[0] < minimum) return left;
      const [precedence, associativity] = operator;
      if (precedence === unchainable) throw unexpectedToken(next);
      this.advance();
      const right = this.parseExpression(associativity === 'right' ? precedence : precedence + 1);
      left = binary(next.text as Operator, left, right);
      unchainable = associativity === 'none' ? precedence : 0;
    }
  }

  private parsePattern(): Pattern {
    if (this.is('variable')) return { kind: 'variable', name: this.advance().text };
    if (this.acceptSymbol('[')) {
      const items: Pattern[] = [];
      do items.push(this.parsePattern());
      while (this.acceptSymbol(','));
      this.expectSymbol(']');
      return { kind: 'array', items };
    }
    this.expectSymbol('{');
    const entries: { key: ObjectKey; value: Pattern | undefined }[] = [];
    do {
      const isVariable = this.is('variable');
      const key = this.parseObjectKey();
      if (isVariable && !this.isSymbol(':')) {
        entries.push({ key, value: undefined });
      } else {
        this.expectSymbol(':');
        entries.push({ key, value: this.parsePattern() });
      }
    } while (this.acceptSymbol(','));
    this.expectSymbol('}');
    return { kind: 'object', entries };
  }

  // Terms.

  private parseTerm(): Term {
    const term = this.parsePrimary();
    for (;;) {
      if (term.suffixes.length > MAX_SUFFIXES) {
        throw new JqError('syntax', 'jq expression is nested too deeply');
      }
      if (this.is('index')) {
        term.suffixes.push({ kind: 'index', index: { kind: 'name', name: this.advance().value } });
      } else if (this.isSymbol('[')) {
        term.suffixes.push(this.parseBracket());
      } else if (this.acceptSymbol('?')) {
        term.suffixes.push({ kind: 'optional' });
      } else if (this.acceptSymbol('.')) {
        term.suffixes.push(
          this.isSymbol('[')
            ? this.parseBracket()
            : { kind: 'index', index: { kind: 'string', string: this.parseString() } },
        );
      } else {
        return term;
      }
    }
  }

  private parsePrimary(): Term {
    const next = this.peek();
    switch (next.type) {
      case 'index':
        this.advance();
        return primary({ kind: 'index', index: { kind: 'name', name: next.value } });
      case 'ident':
      case 'moduleIdent':
        this.advance();
        return primary({ kind: 'func', name: next.text, args: this.parseArguments() });
      case 'variable':
      case 'moduleVariable':
        this.advance();
        return primary({ kind: 'func', name: next.text, args: [] });
      case 'number':
        this.advance();
        return primary({ kind: 'number', text: next.text });
      case 'format': {
        this.advance();
        const string = this.isString() ? this.parseString() : undefined;
        return primary({ kind: 'format', format: next.text, string });
      }
      case 'string':
      case 'stringStart':
        return primary({ kind: 'string', string: this.parseString() });
      case 'keyword':
        return primary(this.parseKeywordTerm());
      case 'symbol':
        return this.parseSymbolTerm();
      default:
        throw unexpectedToken(next);
    }
  }

  private parseArguments(): Query[] {
    const args: Query[] = [];
    if (!this.acceptSymbol('(')) return args;
    do args.push(this.parseQuery());
    while (this.acceptSymbol(';'));
    this.expectSymbol(')');
    return args;
  }

  private parseSymbolTerm(): Term {
    const next = this.peek();
    switch (next.text) {
      case '.': {
        this.advance();
        if (this.isString()) {
          return primary({ kind: 'index', index: { kind: 'string', string: this.parseString() } });
        }
        if (!this.isSymbol('[')) return primary({ kind: 'identity' });
        const suffix = this.parseBracket();
        return suffix.kind === 'index'
          ? primary({ kind: 'index', index: suffix.index })
          : { base: { kind: 'identity' }, suffixes: [suffix] };
      }
      case '..':
        this.advance();
        return primary({ kind: 'recurse' });
      case '+':
      case '-':
        this.advance();
        return primary({ kind: 'unary', op: next.text, term: this.parseTerm() });
      case '(': {
        this.advance();
        const query = this.parseQuery();
        this.expectSymbol(')');
        return primary({ kind: 'query', query });
      }
      case '[': {
        this.advance();
        if (this.acceptSymbol(']')) return primary({ kind: 'array', query: undefined });
        const query = this.parseQuery();
        this.expectSymbol(']');
        return primary({ kind: 'array', query });
      }
      case '{':
        return primary({ kind: 'object', entries: this.parseObject() });
      default:
        throw unexpectedToken(next);
    }
  }

  private parseKeywordTerm(): TermBase {
    const next = this.peek();
    switch (next.text) {
      case 'null':
      case 'true':
      case 'false':
        this.advance();
        return { kind: next.text };
      case 'if':
        return this.parseIf();
      case 'try': {
        this.advance();
        const body = this.parseTermQuery();
        return {
          kind: 'try',
          body,
          catch: this.accept('keyword', 'catch') ? this.parseTermQuery() : undefined,
        };
      }
      case 'reduce':
      case 'foreach':
        return this.parseLoop();
      case 'break':
        this.advance();
        return { kind: 'break', name: this.expect('variable').text };
      default:
        throw unexpectedToken(next);
    }
  }

  /** The body of `try` and `catch` is a single term: `try a + b` is `(try a) + b`. */
  private parseTermQuery(): Query {
    return { defs: [], body: { kind: 'term', term: this.parseTerm() } };
  }

  private parseIf(): TermBase {
    this.expectKeyword('if');
    const cond = this.parseQuery();
    this.expectKeyword('then');
    const consequent = this.parseQuery();
    const elifs: { cond: Query; consequent: Query }[] = [];
    while (this.accept('keyword', 'elif')) {
      const elifCond = this.parseQuery();
      this.expectKeyword('then');
      elifs.push({ cond: elifCond, consequent: this.parseQuery() });
    }
    const alternate = this.accept('keyword', 'else') ? this.parseQuery() : undefined;
    this.expectKeyword('end');
    return { kind: 'if', cond, consequent, elifs, alternate };
  }

  private parseLoop(): TermBase {
    const isReduce = this.advance().text === 'reduce';
    const source = this.parseExpression(LOWEST_OPERATOR);
    this.expectKeyword('as');
    const pattern = this.parsePattern();
    this.expectSymbol('(');
    const start = this.parseQuery();
    this.expectSymbol(';');
    const update = this.parseQuery();
    if (isReduce) {
      this.expectSymbol(')');
      return { kind: 'reduce', source, pattern, start, update };
    }
    const extract = this.acceptSymbol(';') ? this.parseQuery() : undefined;
    this.expectSymbol(')');
    return { kind: 'foreach', source, pattern, start, update, extract };
  }

  private parseBracket(): Suffix {
    this.expectSymbol('[');
    if (this.acceptSymbol(']')) return { kind: 'iterate' };
    let index: Index;
    if (this.acceptSymbol(':')) {
      index = { kind: 'slice', start: undefined, end: this.parseQuery() };
    } else {
      const start = this.parseQuery();
      if (!this.acceptSymbol(':')) index = { kind: 'query', query: start };
      else index = { kind: 'slice', start, end: this.isSymbol(']') ? undefined : this.parseQuery() };
    }
    this.expectSymbol(']');
    return { kind: 'index', index };
  }

  private parseObject(): ObjectEntry[] {
    this.expectSymbol('{');
    const entries: ObjectEntry[] = [];
    if (this.acceptSymbol('}')) return entries;
    do {
      const key = this.parseObjectKey();
      // A computed key always needs a value.
      if (key.kind === 'query' && !this.isSymbol(':')) throw unexpectedToken(this.peek());
      entries.push({ key, value: this.acceptSymbol(':') ? this.parseObjectValue() : undefined });
    } while (this.acceptSymbol(',') && !this.isSymbol('}'));
    this.expectSymbol('}');
    return entries;
  }

  private parseObjectKey(): ObjectKey {
    if (this.is('ident') || this.is('variable') || this.is('keyword')) {
      return { kind: 'name', name: this.advance().text };
    }
    if (this.isString()) return { kind: 'string', string: this.parseString() };
    this.expectSymbol('(');
    const query = this.parseQuery();
    this.expectSymbol(')');
    return { kind: 'query', query };
  }

  private parseObjectValue(): Query {
    const left = this.parseExpression(LOWEST_OPERATOR);
    return this.acceptSymbol('|') ? binary('|', left, this.parseObjectValue()) : left;
  }

  private isString(): boolean {
    return this.is('string') || this.is('stringStart');
  }

  private parseString(): StringLiteral {
    if (this.is('string')) return { text: this.advance().value, parts: undefined };
    this.expect('stringStart');
    const parts: Query[] = [];
    while (!this.accept('stringEnd')) {
      if (this.is('string')) {
        parts.push(termQuery({ kind: 'string', string: { text: this.advance().value, parts: undefined } }));
      } else {
        this.expect('stringQuery');
        const query = this.parseQuery();
        this.expectSymbol(')');
        this.lexer.inString = true;
        parts.push(termQuery({ kind: 'query', query }));
      }
    }
    return { text: '', parts };
  }
}

const primary = (base: TermBase): Term => ({ base, suffixes: [] });

const binary = (op: Operator, left: Query, right: Query): Query => ({
  defs: [],
  body: { kind: 'binary', op, left, right },
});

/** Parses a program; throws a `JqError` with reason `syntax`. */
export const parseJq = (source: string): Program => new Parser(source).parseProgram();
