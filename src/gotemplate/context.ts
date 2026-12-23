/** What a running template carries along: its budget, clock and time zone. */

import { ArgoError } from '../errors.ts';
import type { Value } from './values.ts';

/** The limits of one execution. */
export interface Limits {
  /**
   * Work units: one per node, call, loop iteration and list element, per 8 characters passed to a function and per
   * 256 characters produced. Functions that are slow on purpose, such as `bcrypt`, cost thousands, and
   * repeated searches with a regular expression cost what they take in microseconds.
   */
  readonly maxSteps: number;
  /** The longest string a template may build, its output included, in characters. */
  readonly maxOutputLength: number;
}

/** Limits that no reasonable template reaches: about a second of work and 8 MiB of text. */
export const DEFAULT_LIMITS: Limits = { maxSteps: 1_000_000, maxOutputLength: 8 * 1024 * 1024 };

/** Thrown when a template exceeds its limits. It aborts the execution and cannot be caught by the template. */
export class BudgetError extends ArgoError {
  constructor(message: string) {
    super('TEMPLATE_FAILED', message);
  }
}

/** Counts the work of one execution, nested `tpl` calls included. */
export class Budget {
  readonly limits: Limits;
  #steps = 0;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  /** Charges `steps` units of work. */
  spend(steps: number): void {
    this.#steps += steps;
    if (!(this.#steps <= this.limits.maxSteps)) {
      throw new BudgetError(`template exceeded its budget of ${this.limits.maxSteps} steps`);
    }
  }

  /** Charges for a string of `length` characters; call it before building a string that may be huge. */
  text(length: number): void {
    if (!(length <= this.limits.maxOutputLength)) {
      throw new BudgetError(`template produced more than ${this.limits.maxOutputLength} characters`);
    }
    this.spend(length / 256);
  }
}

/** Renders a template text with the functions and options of the running template, for `tpl`. */
export type NestedRender = (text: string, data: Value) => string;

/** The state functions can use. One context serves one execution. */
export interface CallContext {
  readonly budget: Budget;
  /** The current time in nanoseconds since 1970. */
  now(): bigint;
  /** The reading of the monotonic clock in nanoseconds. */
  monotonic(): bigint;
  /** The IANA name of what Go calls `time.Local`. */
  readonly timeZone: string;
  /** Renders `text` with the running template's functions and options. */
  readonly render: NestedRender;
  /** How many `tpl` calls are active. */
  tplDepth: number;
}
