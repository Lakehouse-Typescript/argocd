/** Decimal arithmetic for sprig's `addf`, `subf`, `mulf` and `divf`: `github.com/shopspring/decimal`. */

import { GoError } from './values.ts';

/** `Div` rounds its result to this many decimal places. */
const DIVISION_PRECISION = 16;

/** The number `value * 10 ** exponent`. */
export class Decimal {
  readonly value: bigint;
  readonly exponent: number;

  constructor(value: bigint, exponent: number) {
    this.value = value;
    this.exponent = exponent;
  }

  /** The shortest decimal number that reads back as `value`. */
  static fromNumber(value: number): Decimal {
    if (!Number.isFinite(value)) {
      const shown = Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
      throw new GoError(`Cannot create a Decimal from ${shown}`);
    }
    const [digits, exponent] = value.toExponential().split('e') as [string, string];
    const [whole, fraction = ''] = digits.split('.') as [string, string | undefined];
    return value === 0
      ? new Decimal(0n, 0)
      : new Decimal(BigInt(whole + fraction), Number(exponent) - fraction.length);
  }

  /** The value scaled to a smaller exponent. */
  #scaled(exponent: number): bigint {
    return this.value * 10n ** BigInt(this.exponent - exponent);
  }

  add(other: Decimal): Decimal {
    const exponent = Math.min(this.exponent, other.exponent);
    return new Decimal(this.#scaled(exponent) + other.#scaled(exponent), exponent);
  }

  subtract(other: Decimal): Decimal {
    return this.add(new Decimal(-other.value, other.exponent));
  }

  multiply(other: Decimal): Decimal {
    return new Decimal(this.value * other.value, this.exponent + other.exponent);
  }

  /** Division rounded half away from zero. */
  divide(other: Decimal): Decimal {
    if (other.value === 0n) throw new GoError('decimal division by 0');
    const shift = this.exponent - other.exponent + DIVISION_PRECISION;
    const dividend = shift < 0 ? this.value : this.value * 10n ** BigInt(shift);
    const divisor = shift < 0 ? other.value * 10n ** BigInt(-shift) : other.value;
    const quotient = dividend / divisor;
    const rest = dividend % divisor;
    const size = (n: bigint): bigint => (n < 0n ? -n : n);
    if (2n * size(rest) < size(divisor)) return new Decimal(quotient, -DIVISION_PRECISION);
    const isNegative = this.value < 0n !== other.value < 0n;
    return new Decimal(quotient + (isNegative ? -1n : 1n), -DIVISION_PRECISION);
  }

  /** The nearest float64. */
  toNumber(): number {
    return Number(`${this.value}e${this.exponent}`);
  }
}
