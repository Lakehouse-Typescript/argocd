/**
 * The expression language of notification triggers, `oncePer`, deep links and other settings: a port of
 * [expr-lang](https://github.com/expr-lang/expr) v1.17.8.
 *
 * ```ts
 * const program = compileExpr("app.status.operationState.phase in ['Succeeded', 'Failed']");
 * program.evaluate({ app }); // true
 * ```
 */
import type { Node } from './ast.ts';
import { Budget, type ExprRunOptions } from './budget.ts';
import { check } from './checker.ts';
import { ExprError, Failure, isStackOverflow, locate } from './errors.ts';
import { compileTree, type Evaluate, type Frame } from './evaluator.ts';
import { optimize } from './optimizer.ts';
import { parse } from './parser.ts';
import { formatValue, toPlain } from './values.ts';

export type { ExprRunOptions } from './budget.ts';
export { ExprError, type ExprErrorReason } from './errors.ts';
export { DURATIONS, fixedLocation, GoDuration, GoLocation, GoTime, LAYOUTS } from './time.ts';

export interface ExprCompileOptions {
  /**
   * Check types and rewrite the expression to run faster, like `expr.Compile`. The default. The rewrites decide some
   * corner cases, for instance `nil in ['']` is true. Without it an expression behaves as with `expr.Eval`, which
   * Argo CD uses for the conditions of deep links.
   */
  optimize?: boolean | undefined;
  /** Upper bound on the parts of an expression. Default 10,000, the limit of expr-lang. */
  maxNodes?: number | undefined;
}

/** A compiled expression. */
export interface ExprProgram {
  readonly source: string;
  /**
   * Evaluates the expression.
   *
   * @param env - names the expression may use. Values are JSON, {@link GoTime} and {@link GoDuration}, or functions
   * that take and return such values. They are never changed. Of an object, only own properties can be read, and only
   * if it is a plain object; methods are out of reach except the listed ones of the time classes.
   * @returns JSON values, time values, or functions. Integers beyond 2^53 are `bigint`s, and maps whose keys are not
   * strings are `Map`s.
   * @throws ExprError when it fails or exceeds a limit.
   */
  evaluate(env?: Readonly<Record<string, unknown>>, options?: ExprRunOptions): unknown;
  /** Like {@link evaluate}, but returns the text that Go prints for the result with `%v`: `2` for the float 2.0. */
  evaluateToString(env?: Readonly<Record<string, unknown>>, options?: ExprRunOptions): string;
}

/** Longer expressions are refused right away. */
const MAX_LENGTH = 1_000_000;

/**
 * Compiles an expression.
 *
 * @throws ExprError when it does not parse, or when its types cannot work, as in `1 + "a"`.
 */
export function compileExpr(source: string, options: ExprCompileOptions = {}): ExprProgram {
  const { evaluate, variableCount } = guard(source, () => {
    if (source.length > MAX_LENGTH) throw new Failure('budget', 'expression is too long', 0);
    let tree: Node = parse(source, options.maxNodes ?? 10_000);
    if (options.optimize !== false) {
      check(tree);
      tree = optimize(tree);
    }
    return compileTree(tree);
  });
  return new Program(source, evaluate, variableCount);
}

class Program implements ExprProgram {
  readonly source: string;
  private readonly run: Evaluate;
  private readonly variableCount: number;

  constructor(source: string, run: Evaluate, variableCount: number) {
    this.source = source;
    this.run = run;
    this.variableCount = variableCount;
  }

  evaluate(env?: Readonly<Record<string, unknown>>, options?: ExprRunOptions): unknown {
    return this.execute(env, options, (value) => toPlain(value));
  }

  evaluateToString(env?: Readonly<Record<string, unknown>>, options?: ExprRunOptions): string {
    return this.execute(env, options, (value, budget) => formatValue(value, budget));
  }

  private execute<T>(
    env: Readonly<Record<string, unknown>> = {},
    options: ExprRunOptions = {},
    finish: (value: unknown, budget: Budget) => T,
  ): T {
    const budget = new Budget(options);
    const frame: Frame = {
      env,
      budget,
      now: options.now ?? (() => new Date()),
      variables: new Array(this.variableCount).fill(null),
      scope: undefined,
      at: 0,
    };
    return guard(
      this.source,
      () => finish(this.run(frame), budget),
      () => frame.at,
    );
  }
}

/** Turns failures into {@link ExprError}s. */
function guard<T>(source: string, action: () => T, place: () => number = () => 0): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof Failure) {
      const position = locate(source, error.at ?? place());
      throw new ExprError(error.reason, error.message, position, { cause: error.cause });
    }
    if (isStackOverflow(error)) {
      const message = 'expression or its data is nested too deeply';
      throw new ExprError('budget', message, locate(source, place()), { cause: error });
    }
    throw error;
  }
}
