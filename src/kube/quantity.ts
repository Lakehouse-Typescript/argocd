/** Kubernetes resource quantities (`100m`, `1Gi`, `1.5e3`), parsed and printed like `resource.Quantity`. */
import { ArgoError } from '../errors.ts';

type Format = 'binary' | 'decimalSI' | 'decimalExponent';
type Parsed = {
  /** The original text when it is printed unchanged. */
  text: string | undefined;
  /** The value is `digits * 10^exponent * 2^power`. */
  digits: bigint;
  exponent: number;
  power: number;
  format: Format;
};

const BINARY = new Map([
  ['Ki', 10],
  ['Mi', 20],
  ['Gi', 30],
  ['Ti', 40],
  ['Pi', 50],
  ['Ei', 60],
]);
const DECIMAL = new Map([
  ['n', -9],
  ['u', -6],
  ['m', -3],
  ['', 0],
  ['k', 3],
  ['M', 6],
  ['G', 9],
  ['T', 12],
  ['P', 15],
  ['E', 18],
]);
const DECIMAL_SUFFIX = new Map([...DECIMAL].map(([suffix, exponent]) => [exponent, suffix]));

function parse(text: string): Parsed {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(.*)$/.exec(text);
  const integer = (match?.[2] ?? '').replace(/^0+/, '');
  const fraction = match?.[3] ?? '';
  if (!match || match[2] + fraction === '') throw invalid();
  const suffix = match[4]!;
  let exponent = 0;
  let power = 0;
  let format: Format = 'decimalSI';
  const decimal = DECIMAL.get(suffix);
  if (decimal !== undefined) exponent = decimal;
  else if (BINARY.has(suffix)) {
    power = BINARY.get(suffix)!;
    format = 'binary';
  } else if (/^[eE][+-]?\d+$/.test(suffix)) {
    exponent = Number(suffix.slice(1));
    format = 'decimalExponent';
  } else throw invalid();
  exponent -= fraction.length;
  if (Math.abs(exponent) > 400 || text.length > 400) throw invalid();
  const digits = (integer || '0') + fraction;
  const magnitude = BigInt(digits);
  // Kubernetes prints what it took for canonical unchanged, such as `+5`. Its test is only a rough one.
  const keepsText =
    format === 'binary'
      ? fraction === '' && 15 - digits.length - Math.floor((power * 3) / 10) - 1 >= 0 && magnitude % 8n !== 0n
      : digits.length <= 18 &&
        exponent >= -9 &&
        exponent % 3 === 0 &&
        !digits.endsWith('000') &&
        digits[0] !== '0';
  return {
    text: keepsText ? text : undefined,
    digits: match[1] === '-' ? -magnitude : magnitude,
    exponent,
    power,
    format,
  };
}

function invalid(): ArgoError {
  return new ArgoError(
    'INVALID_ARGUMENT',
    "quantities must match the regular expression '^([+-]?[0-9.]+)([eEinumkKMGTP]*[-+]?[0-9]*)$'",
  );
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/** Divides and rounds away from zero, which is how quantities lose precision. */
function divideUp(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  if (value % divisor === 0n) return quotient;
  return value < 0n ? quotient - 1n : quotient + 1n;
}

/** The value scaled by 10^9; anything finer is rounded up, as the API server does. */
function toNano(q: Parsed): bigint {
  const scaled = q.digits * 2n ** BigInt(q.power);
  const shift = q.exponent + 9;
  return shift >= 0 ? scaled * pow10(shift) : divideUp(scaled, pow10(-shift));
}

/** Prints a quantity in its canonical form, for example `1000m` as `1` and `1024Mi` as `1Gi`. */
export function canonicalQuantity(text: string): string {
  const parsed = parse(text);
  return parsed.text ?? print(toNano(parsed), parsed.format);
}

/** Like {@link canonicalQuantity}, rounded up to a thousandth: the API server does not store finer resource amounts. */
export function roundToMilli(text: string): string {
  const parsed = parse(text);
  if (parsed.text !== undefined && parsed.exponent >= -3) return parsed.text;
  const million = pow10(6);
  return print(divideUp(toNano(parsed), million) * million, parsed.format);
}

function print(nano: bigint, format: Format): string {
  if (nano === 0n) return '0';
  const sign = nano < 0n ? '-' : '';
  const magnitude = abs(nano);
  if (format === 'binary') {
    const whole = magnitude / pow10(9);
    // A binary quantity below 1024, or a fractional one, falls back to decimal notation.
    if (magnitude % pow10(9) === 0n && whole >= 1024n) {
      let value = whole;
      let suffix = '';
      for (const name of BINARY.keys()) {
        if (value % 1024n !== 0n) break;
        value /= 1024n;
        suffix = name;
      }
      return `${sign}${value}${suffix}`;
    }
  }
  let digits = magnitude;
  let exponent = -9;
  while (digits % 1000n === 0n && (format === 'decimalExponent' || exponent < 18)) {
    digits /= 1000n;
    exponent += 3;
  }
  if (format === 'decimalExponent') return `${sign}${digits}${exponent === 0 ? '' : `e${exponent}`}`;
  return `${sign}${digits}${DECIMAL_SUFFIX.get(exponent)}`;
}

/** The value as a number, for totals and comparisons. */
export function quantityValue(text: string): number {
  const nano = toNano(parse(text));
  const billion = pow10(9);
  return Number(nano / billion) + Number(nano % billion) / 1e9;
}

/** True when `text` is a valid quantity. */
export function isQuantity(text: string): boolean {
  try {
    parse(text);
    return true;
  } catch {
    return false;
  }
}
