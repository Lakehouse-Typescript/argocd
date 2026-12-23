/** The error type of the expression language, and how it points at the source. */
import { ArgoError } from '../errors.ts';

/**
 * Why an expression failed.
 *
 * - `syntax`: it does not parse.
 * - `type`: it parses, but combines values of types that cannot work together, such as `1 + "a"`.
 * - `runtime`: evaluating it in this environment failed.
 * - `budget`: it is too large, or evaluating it took more steps or memory than allowed.
 */
export type ExprErrorReason = 'syntax' | 'type' | 'runtime' | 'budget';

/**
 * Thrown when an expression cannot be compiled or evaluated. The code is `EXPRESSION_INVALID`.
 *
 * The message is laid out like the ones of expr-lang: the problem, `(line:column)`, and the line of the source
 * with a marker under the place.
 */
export class ExprError extends ArgoError {
  readonly reason: ExprErrorReason;
  /** The problem alone, without the position and the source line. */
  readonly detail: string;
  /** Counted from 1. */
  readonly line: number;
  /** Counted from 1, in code points. */
  readonly column: number;

  constructor(
    reason: ExprErrorReason,
    detail: string,
    { line, column, snippet }: SourcePosition,
    options?: ErrorOptions,
  ) {
    super('EXPRESSION_INVALID', snippet === '' ? detail : `${detail} (${line}:${column})${snippet}`, options);
    this.name = 'ExprError';
    this.reason = reason;
    this.detail = detail;
    this.line = line;
    this.column = column;
  }
}

/** A place in the source, ready to be shown. */
export interface SourcePosition {
  line: number;
  column: number;
  /** The source line and a marker below it, or `''` when the line is empty. */
  snippet: string;
}

/** Longer lines are cut, so that errors stay readable. */
const MAX_SNIPPET = 10_000;

/** Finds the line and column of an offset counted in code points. */
export function locate(source: string, offset: number): SourcePosition {
  let line = 1;
  let column = 0;
  let lineStart = 0;
  let position = 0;
  let count = 0;
  for (const char of source) {
    if (count === offset) break;
    position += char.length;
    count++;
    if (char === '\n') {
      line++;
      column = 0;
      lineStart = position;
    } else {
      column++;
    }
  }
  const end = source.indexOf('\n', lineStart);
  const text = source.slice(lineStart, end < 0 ? undefined : end).replaceAll('\t', ' ');
  const snippet = text === '' || text.length > MAX_SNIPPET ? '' : `\n | ${text}\n | ${'.'.repeat(column)}^`;
  return { line, column: column + 1, snippet };
}

/** A failure whose source is not known yet. `compileExpr` and `evaluate` turn it into an {@link ExprError}. */
export class Failure extends Error {
  readonly reason: ExprErrorReason;
  /** Offset into the source in code points; `undefined` when the place is not known yet. */
  readonly at: number | undefined;

  constructor(reason: ExprErrorReason, message: string, at?: number, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
    this.at = at;
  }
}

/** Fails the evaluation with a message, like a Go panic. The evaluator adds the place. */
export function panic(message: string): never {
  throw new Failure('runtime', message);
}

/** Rejects an expression because of its types. The checker adds the place. */
export function panicType(message: string): never {
  throw new Failure('type', message);
}

/** True when the engine gave up because functions called each other too deeply. */
export const isStackOverflow = (error: unknown): boolean =>
  error instanceof RangeError && /call stack/.test(error.message);
