/** The syntax tree of a jq program. The shape follows the grammar of gojq. */
import { type JqNumber, normalizeBigInt, parseNumber } from './values.ts';

export type BinaryOperator =
  '|' | ',' | '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '>' | '<' | '>=' | '<=' | 'and' | 'or' | '//';

export type UpdateOperator = '=' | '|=' | '+=' | '-=' | '*=' | '/=' | '%=' | '//=';

export type Operator = BinaryOperator | UpdateOperator;

/** A query with the functions defined in front of it. */
export interface Query {
  defs: FuncDef[];
  body: QueryBody;
}

export type QueryBody =
  | { kind: 'empty' }
  | { kind: 'term'; term: Term }
  | { kind: 'binary'; op: Operator; left: Query; right: Query }
  /** `left as $a ?// $b | right` */
  | { kind: 'bind'; left: Query; patterns: Pattern[]; right: Query };

export interface FuncDef {
  name: string;
  params: string[];
  body: Query;
}

/** A primary expression followed by suffixes. */
export interface Term {
  base: TermBase;
  suffixes: Suffix[];
}

export type TermBase =
  | { kind: 'identity' }
  | { kind: 'recurse' }
  | { kind: 'null' }
  | { kind: 'true' }
  | { kind: 'false' }
  | { kind: 'index'; index: Index }
  /** A call, or a variable when the name starts with `$`. */
  | { kind: 'func'; name: string; args: Query[] }
  | { kind: 'object'; entries: ObjectEntry[] }
  | { kind: 'array'; query: Query | undefined }
  | { kind: 'number'; text: string }
  | { kind: 'unary'; op: '+' | '-'; term: Term }
  | { kind: 'format'; format: string; string: StringLiteral | undefined }
  | { kind: 'string'; string: StringLiteral }
  | {
      kind: 'if';
      cond: Query;
      consequent: Query;
      elifs: { cond: Query; consequent: Query }[];
      alternate: Query | undefined;
    }
  | { kind: 'try'; body: Query; catch: Query | undefined }
  | { kind: 'reduce'; source: Query; pattern: Pattern; start: Query; update: Query }
  | {
      kind: 'foreach';
      source: Query;
      pattern: Pattern;
      start: Query;
      update: Query;
      extract: Query | undefined;
    }
  | { kind: 'label'; name: string; body: Query }
  | { kind: 'break'; name: string }
  | { kind: 'query'; query: Query };

/** A literal string, or an interpolated one when `parts` is set. */
export interface StringLiteral {
  text: string;
  parts: Query[] | undefined;
}

export type Index =
  | { kind: 'name'; name: string }
  | { kind: 'string'; string: StringLiteral }
  | { kind: 'query'; query: Query }
  | { kind: 'slice'; start: Query | undefined; end: Query | undefined };

export type Suffix = { kind: 'index'; index: Index } | { kind: 'iterate' } | { kind: 'optional' };

export interface ObjectEntry {
  key: ObjectKey;
  value: Query | undefined;
}

export type ObjectKey =
  | { kind: 'name'; name: string }
  | { kind: 'string'; string: StringLiteral }
  | { kind: 'query'; query: Query };

export type Pattern =
  | { kind: 'variable'; name: string }
  | { kind: 'array'; items: Pattern[] }
  | { kind: 'object'; entries: { key: ObjectKey; value: Pattern | undefined }[] };

/** An `import` or `include` statement. Modules are not supported, so only the path is kept. */
export interface Import {
  path: string;
}

/** A parsed program. */
export interface Program {
  imports: Import[];
  query: Query;
}

export const termQuery = (base: TermBase): Query => ({
  defs: [],
  body: { kind: 'term', term: { base, suffixes: [] } },
});

export const callQuery = (name: string, args: Query[] = []): Query => termQuery({ kind: 'func', name, args });

/** Changes the sign of a number. An integer zero stays zero. */
export function negate(value: JqNumber): JqNumber {
  if (typeof value === 'bigint') return normalizeBigInt(-value);
  return value === 0 ? 0 : -value;
}

/** The value of `-1` or `+1`, or `undefined` when the operand is not a number literal. */
export function signedNumber(op: '+' | '-', operand: Term): JqNumber | undefined {
  // Like gojq, this ignores suffixes on the literal: `-1[0]` is -1.
  if (operand.base.kind !== 'number') return undefined;
  const value = parseNumber(operand.base.text);
  if (op === '+') return value;
  return value === 0 && /[.eE]/.test(operand.base.text) ? -0 : negate(value);
}

/** The constant a query is used as an index with (`.["a"]`, `.[0]`), or `undefined` when it must be evaluated. */
function constantKey(query: Query): unknown {
  if (query.body.kind !== 'term') return undefined;
  const { base } = query.body.term;
  switch (base.kind) {
    case 'number':
      return parseNumber(base.text);
    case 'unary':
      return signedNumber(base.op, base.term);
    case 'string':
      return base.string.parts === undefined ? base.string.text : undefined;
    default:
      return undefined;
  }
}

/** The constant key of an index suffix; a slice gives `{start, end}`. */
export function constantIndex(index: Index): unknown {
  switch (index.kind) {
    case 'name':
      return index.name;
    case 'string':
      return index.string.parts === undefined ? index.string.text : undefined;
    case 'query':
      return constantKey(index.query);
    case 'slice': {
      const start = index.start === undefined ? null : constantKey(index.start);
      const end = index.end === undefined ? null : constantKey(index.end);
      return start === undefined || end === undefined ? undefined : { start, end };
    }
  }
}

/** The path of a query made only of constant indices (`.a.b[0]`), or `undefined`. */
export function constantPath(query: Query): unknown[] | undefined {
  if (query.body.kind !== 'term') return undefined;
  const { base, suffixes } = query.body.term;
  let path: unknown[];
  if (base.kind === 'index') {
    const key = constantIndex(base.index);
    if (key === undefined) return undefined;
    path = [key];
  } else if (base.kind === 'query') {
    const inner = constantPath(base.query);
    if (inner === undefined) return undefined;
    path = inner;
  } else {
    return undefined;
  }
  for (const suffix of suffixes) {
    const key = suffix.kind === 'index' ? constantIndex(suffix.index) : undefined;
    if (key === undefined) return undefined;
    path = [...path, key];
  }
  return path;
}
