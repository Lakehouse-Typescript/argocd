/** Syntax tree of a Lua chunk. Lines follow gopher-lua: a binary expression has the line of its first operand. */

export interface Name {
  kind: 'ident';
  line: number;
  name: string;
}

export interface Index {
  kind: 'index';
  line: number;
  object: Expr;
  key: Expr;
}

export interface Call {
  kind: 'call';
  line: number;
  /** The called expression, or null for a method call. */
  func: Expr | null;
  receiver: Expr | null;
  method: string;
  args: Expr[];
  /** Written in parentheses, so only the first result counts. */
  single: boolean;
}

export interface FunctionExpr {
  kind: 'function';
  line: number;
  lastLine: number;
  params: string[];
  isVararg: boolean;
  body: Stmt[];
}

export interface TableField {
  key: Expr | null;
  value: Expr;
}

export type ArithmeticOperator = '+' | '-' | '*' | '/' | '%' | '^';
export type RelationalOperator = '<' | '>' | '<=' | '>=' | '==' | '~=';

export type Expr =
  | { kind: 'nil' | 'true' | 'false'; line: number }
  | { kind: 'number'; line: number; value: number }
  | { kind: 'string'; line: number; value: string }
  | { kind: 'vararg'; line: number; single: boolean }
  | Name
  | Index
  | Call
  | FunctionExpr
  | { kind: 'table'; line: number; fields: TableField[] }
  | { kind: 'logical'; line: number; operator: 'and' | 'or'; left: Expr; right: Expr }
  | { kind: 'relational'; line: number; operator: RelationalOperator; left: Expr; right: Expr }
  | { kind: 'arithmetic'; line: number; operator: ArithmeticOperator; left: Expr; right: Expr }
  | { kind: 'concat'; line: number; left: Expr; right: Expr }
  | { kind: 'minus' | 'not' | 'length'; line: number; operand: Expr };

/** `lastLine` is 0 where gopher-lua does not record it. */
export type Stmt =
  | { kind: 'assign'; line: number; lastLine: number; targets: (Name | Index)[]; values: Expr[] }
  | { kind: 'local'; line: number; lastLine: number; names: string[]; values: Expr[] }
  | { kind: 'callstat'; line: number; lastLine: number; call: Call }
  | { kind: 'do'; line: number; lastLine: number; body: Stmt[] }
  | { kind: 'while'; line: number; lastLine: number; condition: Expr; body: Stmt[] }
  | { kind: 'repeat'; line: number; lastLine: number; condition: Expr; body: Stmt[] }
  | IfStmt
  | {
      kind: 'numfor';
      line: number;
      lastLine: number;
      name: string;
      init: Expr;
      limit: Expr;
      step: Expr | null;
      body: Stmt[];
    }
  | { kind: 'genfor'; line: number; lastLine: number; names: string[]; values: Expr[]; body: Stmt[] }
  | { kind: 'funcdef'; line: number; lastLine: number; target: Name | Index; func: FunctionExpr }
  | {
      kind: 'methoddef';
      line: number;
      lastLine: number;
      receiver: Name | Index;
      method: string;
      func: FunctionExpr;
    }
  | { kind: 'return'; line: number; lastLine: number; values: Expr[] }
  | { kind: 'break'; line: number; lastLine: number }
  | { kind: 'label'; line: number; lastLine: number; name: string }
  | { kind: 'goto'; line: number; lastLine: number; label: string };

export interface IfStmt {
  kind: 'if';
  line: number;
  lastLine: number;
  /** `if` and `elseif` branches in order. */
  branches: { line: number; condition: Expr; body: Stmt[] }[];
  otherwise: Stmt[];
}
