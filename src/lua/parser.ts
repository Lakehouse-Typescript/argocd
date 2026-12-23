/** Recursive-descent parser that accepts the same language and reports the same errors as gopher-lua's grammar. */

import type { Call, Expr, FunctionExpr, IfStmt, Index, Name, Stmt, TableField } from './ast.ts';
import { Lexer, type LuaSyntaxError, T } from './lexer.ts';
import { parseNumber } from './number.ts';

const CH = {
  hash: 35,
  percent: 37,
  open: 40,
  close: 41,
  star: 42,
  plus: 43,
  comma: 44,
  minus: 45,
  dot: 46,
  slash: 47,
  colon: 58,
  semicolon: 59,
  less: 60,
  equals: 61,
  greater: 62,
  openBracket: 91,
  closeBracket: 93,
  caret: 94,
  openBrace: 123,
  closeBrace: 125,
} as const;

interface Binary {
  left: number;
  right: number;
  build(left: Expr, right: Expr): Expr;
}

const arithmetic = (left: number, right: number, operator: '+' | '-' | '*' | '/' | '%' | '^'): Binary => ({
  left,
  right,
  build: (l, r) => ({ kind: 'arithmetic', line: l.line, operator, left: l, right: r }),
});
const relational = (operator: '<' | '>' | '<=' | '>=' | '==' | '~='): Binary => ({
  left: 3,
  right: 3,
  build: (l, r) => ({ kind: 'relational', line: l.line, operator, left: l, right: r }),
});
const logical = (priority: number, operator: 'and' | 'or'): Binary => ({
  left: priority,
  right: priority,
  build: (l, r) => ({ kind: 'logical', line: l.line, operator, left: l, right: r }),
});

const BINARY = new Map<number, Binary>([
  [T.Or, logical(1, 'or')],
  [T.And, logical(2, 'and')],
  [CH.less, relational('<')],
  [CH.greater, relational('>')],
  [T.Lte, relational('<=')],
  [T.Gte, relational('>=')],
  [T.Eqeq, relational('==')],
  [T.Neq, relational('~=')],
  [T.Concat, { left: 5, right: 4, build: (l, r) => ({ kind: 'concat', line: l.line, left: l, right: r }) }],
  [CH.plus, arithmetic(6, 6, '+')],
  [CH.minus, arithmetic(6, 6, '-')],
  [CH.star, arithmetic(7, 7, '*')],
  [CH.slash, arithmetic(7, 7, '/')],
  [CH.percent, arithmetic(7, 7, '%')],
  [CH.caret, arithmetic(10, 9, '^')],
]);
const UNARY_PRIORITY = 8;

/** Nesting of expressions, blocks and functions; protects the native stack of the parser and the compiler. */
const MAX_NESTING = 400;
/** Length of a left-associative operator or call chain, which nests in the tree although the source is flat. */
const MAX_CHAIN = 2000;

/** Parses a script given as a Lua string. Throws a {@link LuaSyntaxError}. */
export function parse(source: string, name: string): Stmt[] {
  return new Parser(source, name).chunk();
}

class Parser {
  private readonly lexer: Lexer;
  private nesting = 0;

  constructor(source: string, name: string) {
    this.lexer = new Lexer(source, name);
    this.lexer.advance();
  }

  chunk(): Stmt[] {
    const body = this.block();
    if (this.lexer.type !== T.EOF) {
      throw this.syntaxError();
    }
    return body;
  }

  private syntaxError(): LuaSyntaxError {
    return this.lexer.error('syntax error');
  }

  private enter(): void {
    if (++this.nesting > MAX_NESTING) {
      throw this.lexer.error('chunk has too many syntax levels');
    }
  }

  private accept(type: number): boolean {
    if (this.lexer.type !== type) {
      return false;
    }
    this.lexer.advance();
    return true;
  }

  /** Consumes a token of the given type and returns its line. */
  private expect(type: number): number {
    if (this.lexer.type !== type) {
      throw this.syntaxError();
    }
    const line = this.lexer.tokenLine;
    this.lexer.advance();
    return line;
  }

  private identifier(): string {
    const text = this.lexer.text;
    this.expect(T.Ident);
    return text;
  }

  private atBlockEnd(): boolean {
    const type = this.lexer.type;
    return type === T.EOF || type === T.End || type === T.Else || type === T.ElseIf || type === T.Until;
  }

  private block(): Stmt[] {
    this.enter();
    const body: Stmt[] = [];
    while (!this.atBlockEnd()) {
      if (this.accept(CH.semicolon)) {
        continue;
      }
      const type = this.lexer.type;
      if (type === T.Return || type === T.Break) {
        body.push(this.lastStatement());
        this.accept(CH.semicolon);
        if (!this.atBlockEnd()) {
          throw this.syntaxError();
        }
        break;
      }
      body.push(this.statement());
    }
    this.nesting--;
    return body;
  }

  private lastStatement(): Stmt {
    const line = this.lexer.tokenLine;
    if (this.accept(T.Break)) {
      return { kind: 'break', line, lastLine: 0 };
    }
    this.lexer.advance();
    const values = this.atBlockEnd() || this.lexer.type === CH.semicolon ? [] : this.expressions();
    return { kind: 'return', line, lastLine: 0, values };
  }

  private statement(): Stmt {
    const line = this.lexer.tokenLine;
    switch (this.lexer.type) {
      case T.If:
        return this.ifStatement(line);
      case T.While: {
        this.lexer.advance();
        const condition = this.expression();
        this.expect(T.Do);
        const body = this.block();
        return { kind: 'while', line, lastLine: this.expect(T.End), condition, body };
      }
      case T.Do: {
        this.lexer.advance();
        const body = this.block();
        return { kind: 'do', line, lastLine: this.expect(T.End), body };
      }
      case T.For:
        return this.forStatement(line);
      case T.Repeat: {
        this.lexer.advance();
        const body = this.block();
        this.expect(T.Until);
        const condition = this.expression();
        return { kind: 'repeat', line, lastLine: condition.line, condition, body };
      }
      case T.Function:
        return this.functionStatement(line);
      case T.Local:
        return this.localStatement(line);
      case T.DoubleColon: {
        this.lexer.advance();
        const name = this.identifier();
        this.expect(T.DoubleColon);
        return { kind: 'label', line, lastLine: 0, name };
      }
      case T.Goto:
        this.lexer.advance();
        return { kind: 'goto', line, lastLine: 0, label: this.identifier() };
      default:
        return this.expressionStatement();
    }
  }

  private ifStatement(line: number): Stmt {
    const statement: IfStmt = { kind: 'if', line, lastLine: 0, branches: [], otherwise: [] };
    let branchLine = line;
    do {
      this.lexer.advance();
      const condition = this.expression();
      this.expect(T.Then);
      statement.branches.push({ line: branchLine, condition, body: this.block() });
      if (statement.branches.length > MAX_CHAIN) {
        throw this.lexer.error('chunk has too many syntax levels');
      }
      branchLine = this.lexer.tokenLine;
    } while (this.lexer.type === T.ElseIf);
    if (this.accept(T.Else)) {
      statement.otherwise = this.block();
    }
    statement.lastLine = this.expect(T.End);
    return statement;
  }

  private forStatement(line: number): Stmt {
    this.lexer.advance();
    const name = this.identifier();
    if (this.accept(CH.equals)) {
      const init = this.expression();
      this.expect(CH.comma);
      const limit = this.expression();
      const step = this.accept(CH.comma) ? this.expression() : null;
      this.expect(T.Do);
      const body = this.block();
      return { kind: 'numfor', line, lastLine: this.expect(T.End), name, init, limit, step, body };
    }
    const names = [name];
    while (this.accept(CH.comma)) {
      names.push(this.identifier());
    }
    this.expect(T.In);
    const values = this.expressions();
    this.expect(T.Do);
    const body = this.block();
    return { kind: 'genfor', line, lastLine: this.expect(T.End), names, values, body };
  }

  private functionStatement(line: number): Stmt {
    this.lexer.advance();
    const nameLine = this.lexer.tokenLine;
    let target: Name | Index = { kind: 'ident', line: nameLine, name: this.identifier() };
    let depth = 0;
    while (this.accept(CH.dot)) {
      const keyLine = this.lexer.tokenLine;
      const key: Expr = { kind: 'string', line: keyLine, value: this.identifier() };
      target = { kind: 'index', line: keyLine, object: target, key };
      if (++depth > MAX_CHAIN) {
        throw this.lexer.error('chunk has too many syntax levels');
      }
    }
    if (this.accept(CH.colon)) {
      const method = this.identifier();
      const func = this.functionBody();
      return { kind: 'methoddef', line, lastLine: func.lastLine, receiver: target, method, func };
    }
    const func = this.functionBody();
    return { kind: 'funcdef', line, lastLine: func.lastLine, target, func };
  }

  private localStatement(line: number): Stmt {
    this.lexer.advance();
    if (this.accept(T.Function)) {
      const name = this.identifier();
      const func = this.functionBody();
      return { kind: 'local', line, lastLine: func.lastLine, names: [name], values: [func] };
    }
    const names = [this.identifier()];
    while (this.accept(CH.comma)) {
      names.push(this.identifier());
    }
    const values = this.accept(CH.equals) ? this.expressions() : [];
    return { kind: 'local', line, lastLine: 0, names, values };
  }

  private expressionStatement(): Stmt {
    const first = this.prefixExpression();
    const { expr } = first;
    if (first.isVariable && (this.lexer.type === CH.equals || this.lexer.type === CH.comma)) {
      const targets = [expr as Name | Index];
      while (this.accept(CH.comma)) {
        const target = this.prefixExpression();
        if (!target.isVariable) {
          throw this.syntaxError();
        }
        targets.push(target.expr as Name | Index);
      }
      this.expect(CH.equals);
      return { kind: 'assign', line: expr.line, lastLine: 0, targets, values: this.expressions() };
    }
    if (expr.kind !== 'call') {
      throw this.lexer.error('parse error');
    }
    return { kind: 'callstat', line: expr.line, lastLine: 0, call: expr };
  }

  private expressions(): Expr[] {
    const values = [this.expression()];
    while (this.accept(CH.comma)) {
      values.push(this.expression());
    }
    return values;
  }

  private expression(limit = 0): Expr {
    this.enter();
    let left = this.unary();
    for (let chain = 0; ; chain++) {
      const operator = BINARY.get(this.lexer.type);
      if (operator === undefined || operator.left <= limit) {
        break;
      }
      if (chain > MAX_CHAIN) {
        throw this.lexer.error('chunk has too many syntax levels');
      }
      this.lexer.advance();
      left = operator.build(left, this.expression(operator.right));
    }
    this.nesting--;
    return left;
  }

  private unary(): Expr {
    const type = this.lexer.type;
    if (type !== T.Not && type !== CH.minus && type !== CH.hash) {
      return this.simpleExpression();
    }
    this.lexer.advance();
    const operand = this.expression(UNARY_PRIORITY);
    const kind = type === T.Not ? 'not' : type === CH.minus ? 'minus' : 'length';
    return { kind, line: operand.line, operand };
  }

  private simpleExpression(): Expr {
    const { type, tokenLine: line, text } = this.lexer;
    switch (type) {
      case T.Nil:
        this.lexer.advance();
        return { kind: 'nil', line };
      case T.True:
        this.lexer.advance();
        return { kind: 'true', line };
      case T.False:
        this.lexer.advance();
        return { kind: 'false', line };
      case T.Number:
        this.lexer.advance();
        return { kind: 'number', line, value: parseNumber(text) ?? Number.NaN };
      case T.String:
        this.lexer.advance();
        return { kind: 'string', line, value: text };
      case T.Dots:
        this.lexer.advance();
        return { kind: 'vararg', line, single: false };
      case CH.openBrace:
        return this.table();
      case T.Function: {
        this.lexer.advance();
        const func = this.functionBody();
        func.line = line;
        return func;
      }
      default:
        return this.prefixExpression().expr;
    }
  }

  /** Parses a variable, call or parenthesised expression. `isVariable` tells whether it can be assigned to. */
  private prefixExpression(): { expr: Expr; isVariable: boolean } {
    const line = this.lexer.tokenLine;
    let expr: Expr;
    let isVariable = false;
    if (this.lexer.type === T.Ident) {
      expr = { kind: 'ident', line, name: this.identifier() };
      isVariable = true;
    } else {
      this.expect(CH.open);
      expr = this.parenthesised(line);
    }
    for (let chain = 0; ; chain++) {
      if (chain > MAX_CHAIN) {
        throw this.lexer.error('chunk has too many syntax levels');
      }
      switch (this.lexer.type) {
        case CH.dot: {
          this.lexer.advance();
          const keyLine = this.lexer.tokenLine;
          const key: Expr = { kind: 'string', line: keyLine, value: this.identifier() };
          expr = { kind: 'index', line: expr.line, object: expr, key };
          isVariable = true;
          break;
        }
        case CH.openBracket: {
          this.lexer.advance();
          const key = this.expression();
          this.expect(CH.closeBracket);
          expr = { kind: 'index', line: expr.line, object: expr, key };
          isVariable = true;
          break;
        }
        case CH.colon: {
          this.lexer.advance();
          const method = this.identifier();
          expr = this.call(null, expr, method, this.callArguments());
          isVariable = false;
          break;
        }
        case CH.open:
        case CH.openBrace:
        case T.String:
          expr = this.call(expr, null, '', this.callArguments());
          isVariable = false;
          break;
        default:
          return { expr, isVariable };
      }
    }
  }

  private call(func: Expr | null, receiver: Expr | null, method: string, args: Expr[]): Call {
    const line = (func ?? receiver)?.line ?? 0;
    return { kind: 'call', line, func, receiver, method, args, single: false };
  }

  /** The rest of `( expression )`. The expression takes the line of the parenthesis unless it is a plain call. */
  private parenthesised(line: number): Expr {
    const inner = this.expression();
    this.expect(CH.close);
    if (inner.kind === 'call' && !inner.single) {
      inner.single = true;
    } else {
      if (inner.kind === 'vararg') {
        inner.single = true;
      }
      inner.line = line;
    }
    return inner;
  }

  private callArguments(): Expr[] {
    const { type, tokenLine: line, text } = this.lexer;
    if (type === T.String) {
      this.lexer.advance();
      return [{ kind: 'string', line, value: text }];
    }
    if (type === CH.openBrace) {
      return [this.table()];
    }
    this.expect(CH.open);
    if (this.accept(CH.close)) {
      return [];
    }
    const args = this.expressions();
    this.expect(CH.close);
    return args;
  }

  private functionBody(): FunctionExpr {
    const line = this.expect(CH.open);
    const params: string[] = [];
    let isVararg = false;
    if (this.lexer.type !== CH.close) {
      do {
        if (this.accept(T.Dots)) {
          isVararg = true;
          break;
        }
        params.push(this.identifier());
      } while (this.accept(CH.comma));
    }
    this.expect(CH.close);
    const body = this.block();
    return { kind: 'function', line, lastLine: this.expect(T.End), params, isVararg, body };
  }

  private table(): Expr {
    const line = this.expect(CH.openBrace);
    const fields: TableField[] = [];
    while (this.lexer.type !== CH.closeBrace) {
      fields.push(this.tableField());
      if (this.lexer.type === CH.closeBrace) {
        break;
      }
      if (this.lexer.type !== CH.comma && this.lexer.type !== CH.semicolon) {
        throw this.syntaxError();
      }
      // The grammar accepts repeated separators after a field.
      while (this.accept(CH.comma) || this.accept(CH.semicolon)) {}
    }
    this.lexer.advance();
    return { kind: 'table', line, fields };
  }

  private tableField(): TableField {
    const line = this.lexer.tokenLine;
    if (this.accept(CH.openBracket)) {
      const key = this.expression();
      this.expect(CH.closeBracket);
      this.expect(CH.equals);
      return { key, value: this.expression() };
    }
    const startsWithName = this.lexer.type === T.Ident;
    const value = this.expression();
    if (startsWithName && value.kind === 'ident' && this.lexer.type === CH.equals) {
      this.lexer.advance();
      return { key: { kind: 'string', line, value: value.name }, value: this.expression() };
    }
    return { key: null, value };
  }
}
