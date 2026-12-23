/** Limits on what one evaluation may cost. */
import { Failure } from './errors.ts';

/** Limits of one evaluation. */
export interface ExprRunOptions {
  /** Upper bound on units of work, such as items visited by `filter`. Default 10,000,000. */
  maxSteps?: number | undefined;
  /**
   * Upper bound on elements of arrays and maps, and bytes of repeated strings, that the expression creates.
   * Default 1,000,000, the limit of expr-lang.
   */
  memoryBudget?: number | undefined;
  /** The clock behind the function `now`. */
  now?: (() => Date) | undefined;
}

const orDefault = (value: number | undefined, fallback: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : value;

/** Counts work and memory, and throws a {@link Failure} when a limit is passed. */
export class Budget {
  private steps: number;
  private memory: number;

  constructor(options: ExprRunOptions = {}) {
    this.steps = orDefault(options.maxSteps, 10_000_000);
    this.memory = orDefault(options.memoryBudget, 1_000_000);
  }

  /** Records `units` of work. */
  step(units: number): void {
    this.steps -= units;
    if (this.steps < 0) throw new Failure('budget', 'expression exceeded its step limit');
  }

  /** Records work on a text of `length` characters. */
  stepText(length: number): void {
    this.step(1 + length / 8);
  }

  /** Records work on a value that may be a long text. */
  stepValue(value: unknown): void {
    if (typeof value === 'string' || value instanceof Uint8Array) this.stepText(value.length);
  }

  /** Records `size` elements or bytes, counted the way expr-lang counts them. */
  allocate(size: number): void {
    this.memory -= size;
    if (this.memory <= 0) throw new Failure('budget', 'memory budget exceeded');
    this.step(size);
  }
}
