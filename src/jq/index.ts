/**
 * The jq language, as Argo CD uses it in `ignoreDifferences[].jqPathExpressions`.
 *
 * This is a port of gojq v0.12.19, the interpreter inside Argo CD, and shares its differences from the original
 * jq: objects are visited and printed in key order, integers have any size, regular expressions are RE2, and
 * there are no modules, no `input` and no environment (`env` and `$ENV` are empty).
 */
import type { JqRunOptions } from './budget.ts';
import { compileProgram } from './compiler.ts';
import { JqError } from './errors.ts';
import { Machine } from './machine.ts';
import { parseJq } from './parser.ts';

export type { JqRunOptions } from './budget.ts';
export { JqError, type JqErrorReason } from './errors.ts';

/** A compiled jq expression. It holds no state, so one program can serve any number of runs. */
export interface JqProgram {
  /** The source text. */
  readonly expression: string;
  /**
   * Runs the program on a JSON value and yields its outputs as they are asked for. Integers beyond 2^53 may be
   * given as `bigint`, and come back as `bigint`.
   *
   * The input is never changed. Outputs may share parts with the input and with each other, so copy an output
   * before changing it. Iterating throws a {@link JqError} when the program fails or passes a limit; outputs
   * before that point are valid. The clock for `timeoutMs` starts with this call.
   */
  run(input: unknown, options?: JqRunOptions): IterableIterator<unknown>;
}

/** Longest expression accepted. */
const MAX_EXPRESSION_LENGTH = 1_000_000;

/**
 * Compiles a jq expression. Throws a {@link JqError} with reason `syntax` or `compile` when it is invalid.
 *
 * ```ts
 * const program = compileJq('del(.spec.containers[] | select(.name == "istio-proxy"))');
 * const [result] = program.run(manifest);
 * ```
 */
export function compileJq(expression: string): JqProgram {
  if (expression.length > MAX_EXPRESSION_LENGTH) throw new JqError('syntax', 'jq expression is too long');
  try {
    const bytecode = compileProgram(parseJq(expression));
    return { expression, run: (input, options) => new Machine(bytecode, input, options) };
  } catch (error) {
    if (error instanceof RangeError) throw new JqError('syntax', 'jq expression is nested too deeply');
    throw error;
  }
}
