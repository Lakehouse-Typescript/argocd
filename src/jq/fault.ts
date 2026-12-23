/**
 * Errors inside a running jq program.
 *
 * They are ordinary return values rather than exceptions, because programs raise and catch them all the time
 * (`..` alone produces one for every scalar). The message is built only when somebody reads it.
 */
import { describe, encodeJson, int64Of, preview } from './values.ts';

/**
 * - `plain`: a type error and the like; `catch` receives the message.
 * - `value`: raised by `error`; `catch` receives the value.
 * - `break`: leaves a `label`; cannot be caught.
 * - `halt`: raised by `halt` and `halt_error`; cannot be caught.
 * - `uncaught`: an error raised after the body of its `try` had already produced a value.
 */
export type FaultKind = 'plain' | 'value' | 'break' | 'halt' | 'uncaught';

export class Fault {
  readonly kind: FaultKind;
  /** The raised value of a `value` or `halt` fault, the label of a `break`, the original of an `uncaught`. */
  readonly value: unknown;
  private readonly text: () => string;

  constructor(kind: FaultKind, text: () => string, value?: unknown) {
    this.kind = kind;
    this.text = text;
    this.value = value;
  }

  get message(): string {
    return this.text();
  }
}

const plain = (text: () => string): Fault => new Fault('plain', text);

const errorText = (value: unknown): string =>
  `error: ${typeof value === 'string' ? value : encodeJson(value)}`;

/** One constructor per message of gojq. */
export const faults = {
  message: (text: string): Fault => plain(() => text),
  raised: (value: unknown): Fault => new Fault('value', () => errorText(value), value),
  halt: (value: unknown): Fault => new Fault('halt', () => `halt ${errorText(value)}`, value),
  breakLabel: (name: string, label: unknown): Fault =>
    new Fault('break', () => `label not defined: ${name}`, label),
  uncaught: (fault: Fault): Fault => new Fault('uncaught', () => fault.message, fault),
  expectedObject: (v: unknown): Fault => plain(() => `expected an object but got: ${describe(v)}`),
  expectedArray: (v: unknown): Fault => plain(() => `expected an array but got: ${describe(v)}`),
  cannotIterate: (v: unknown): Fault => plain(() => `cannot iterate over: ${describe(v)}`),
  negativeIndex: (v: number): Fault =>
    plain(() => `array index should not be negative: ${preview(int64Of(v))}`),
  indexTooLarge: (v: number): Fault => plain(() => `array index too large: ${preview(int64Of(v))}`),
  repeatTooLarge: (s: string, n: number): Fault =>
    plain(() => `repeat string result too large: ${preview(s)} * ${preview(n)}`),
  keyNotString: (v: unknown): Fault =>
    plain(() => `expected a string for object key but got: ${describe(v)}`),
  arrayIndexNotNumber: (v: unknown): Fault =>
    plain(() => `expected a number for indexing an array but got: ${describe(v)}`),
  stringIndexNotNumber: (v: unknown): Fault =>
    plain(() => `expected a number for indexing a string but got: ${describe(v)}`),
  expectedStartEnd: (v: unknown): Fault =>
    plain(() => `expected "start" and "end" for slicing but got: ${describe(v)}`),
  invalidPath: (v: unknown): Fault => plain(() => `invalid path against: ${describe(v)}`),
  invalidPathIteration: (v: unknown): Fault =>
    plain(() => `invalid path on iterating against: ${describe(v)}`),
  negativeDepth: (v: number): Fault => plain(() => `flatten depth should not be negative: ${preview(v)}`),
  formatNotFound: (name: string): Fault => plain(() => `format not defined: ${name}`),
  formatRow: (type: string, v: unknown): Fault =>
    plain(() => `@${type} cannot format an array including: ${describe(v)}`),
  unary: (name: string, v: unknown): Fault => plain(() => `cannot ${name}: ${describe(v)}`),
  binary: (name: string, l: unknown, r: unknown): Fault =>
    plain(() => `cannot ${name}: ${describe(l)} and ${describe(r)}`),
  zeroDivision: (l: unknown, r: unknown): Fault =>
    plain(() => `cannot divide ${describe(l)} by: ${describe(r)}`),
  zeroModulo: (l: unknown, r: unknown): Fault =>
    plain(() => `cannot modulo ${describe(l)} by: ${describe(r)}`),
  /** `name` does not accept the input `v`. */
  type0: (name: string, v: unknown): Fault => plain(() => `${name} cannot be applied to: ${describe(v)}`),
  type1: (name: string, v: unknown, w: unknown): Fault =>
    plain(() => `${name}(${preview(w)}) cannot be applied to: ${describe(v)}`),
  type2: (name: string, v: unknown, w: unknown, x: unknown): Fault =>
    plain(() => `${name}(${preview(w)}; ${preview(x)}) cannot be applied to: ${describe(v)}`),
  /** `name` failed on the input `v` because of `cause`. */
  wrap0: (name: string, v: unknown, cause: string | Fault): Fault =>
    plain(() => `${name} cannot be applied to ${preview(v)}: ${causeText(cause)}`),
  wrap1: (name: string, v: unknown, w: unknown, cause: string | Fault): Fault =>
    plain(() => `${name}(${preview(w)}) cannot be applied to ${preview(v)}: ${causeText(cause)}`),
  wrap2: (name: string, v: unknown, w: unknown, x: unknown, cause: string | Fault): Fault =>
    plain(
      () => `${name}(${preview(w)}; ${preview(x)}) cannot be applied to ${preview(v)}: ${causeText(cause)}`,
    ),
};

const causeText = (cause: string | Fault): string => (typeof cause === 'string' ? cause : cause.message);
