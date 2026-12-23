/** Limits on what one run of a jq program may use. */
import { JqError } from './errors.ts';

/** Limits for one run. Every field has a default, so a hostile expression cannot hang or exhaust the process. */
export interface JqRunOptions {
  /** Wall-clock limit in milliseconds, counted from the start of the iteration. Default 1000, as in Argo CD. */
  timeoutMs?: number;
  /**
   * Limit on work units: one per interpreter instruction, plus units in proportion to the data that built-in
   * functions read or copy. Default 100 million.
   */
  maxSteps?: number;
  /** Limit on the bytes allocated for arrays, objects and strings over the whole run (an estimate). Default 512 MiB. */
  maxMemoryBytes?: number;
  /** Limit on nested function calls and on pending alternatives. Default 200 000. */
  maxDepth?: number;
}

/** Work units between two looks at the clock. */
const CHECK_INTERVAL = 4096;

const positive = (value: number | undefined, fallback: number): number =>
  value === undefined || Number.isNaN(value) ? fallback : value;

/** Counts work and memory, and throws a {@link JqError} when a limit is passed. */
export class Budget {
  readonly maxDepth: number;
  /** Units left before the next check. */
  private fuel = 0;
  private stepsLeft: number;
  private bytesLeft: number;
  private readonly deadline: number;
  private readonly options: JqRunOptions;

  constructor(options: JqRunOptions = {}) {
    this.options = options;
    this.stepsLeft = positive(options.maxSteps, 100_000_000);
    this.bytesLeft = positive(options.maxMemoryBytes, 512 * 1024 * 1024);
    this.maxDepth = positive(options.maxDepth, 200_000);
    this.deadline = performance.now() + this.timeoutMs;
  }

  private get timeoutMs(): number {
    return positive(this.options.timeoutMs, 1000);
  }

  /** Records `units` of work. */
  step(units: number): void {
    this.fuel -= units;
    if (this.fuel < 0) this.refuel();
  }

  /** Records an allocation of about `bytes` bytes. */
  allocate(bytes: number): void {
    this.bytesLeft -= bytes;
    if (this.bytesLeft < 0) throw new JqError('budget', 'jq program exceeded its memory limit');
    this.step(Math.floor(bytes / 64));
  }

  /** Throws when `depth` nested calls or pending alternatives are too many. */
  checkDepth(depth: number): void {
    if (depth > this.maxDepth) throw new JqError('budget', 'jq program is nested too deeply');
  }

  private refuel(): void {
    this.stepsLeft += this.fuel;
    if (this.stepsLeft < 0) throw new JqError('budget', 'jq program exceeded its step limit');
    if (performance.now() > this.deadline) {
      throw new JqError('timeout', `jq program timed out (${this.timeoutMs}ms)`);
    }
    this.fuel = Math.min(CHECK_INTERVAL, this.stepsLeft);
    this.stepsLeft -= this.fuel;
  }
}
