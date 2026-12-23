/** The error type of the jq interpreter. */
import { ArgoError } from '../errors.ts';

/**
 * Why a jq program failed.
 *
 * - `syntax`: the expression does not parse.
 * - `compile`: it parses, but uses an unknown function, variable or label.
 * - `runtime`: evaluating it on this input failed (`cannot iterate over: ...`, `error("...")`).
 * - `halt`: the program called `halt` or `halt_error`.
 * - `timeout`: the run passed {@link JqRunOptions.timeoutMs}.
 * - `budget`: the run used more steps, memory or nesting than allowed.
 */
export type JqErrorReason = 'syntax' | 'compile' | 'runtime' | 'halt' | 'timeout' | 'budget';

/** Thrown when a jq expression cannot be compiled or fails on an input. The code is `EXPRESSION_INVALID`. */
export class JqError extends ArgoError {
  /** What kind of failure this is. */
  readonly reason: JqErrorReason;
  /** The value given to `error` or `halt_error`; `undefined` for every other failure. */
  readonly value: unknown;

  constructor(reason: JqErrorReason, message: string, value?: unknown) {
    super('EXPRESSION_INVALID', message);
    this.name = 'JqError';
    this.reason = reason;
    this.value = value;
  }
}
