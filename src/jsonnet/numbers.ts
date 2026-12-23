/** Number formatting with the exact output of the Go verbs that go-jsonnet uses. */

/** Decimal digits and the position of the decimal point: the value is `0.DIGITS * 10**point`. */
interface Decimal {
  negative: boolean;
  digits: string;
  point: number;
}

/** Splits the output of `String(number)`, `toExponential` or `toPrecision`; drops trailing zeros. */
function decimalOf(text: string): Decimal {
  const negative = text.startsWith('-');
  let mantissa = negative ? text.slice(1) : text;
  let exponent = 0;
  const e = mantissa.indexOf('e');
  if (e !== -1) {
    exponent = Number(mantissa.slice(e + 1));
    mantissa = mantissa.slice(0, e);
  }
  const dot = mantissa.indexOf('.');
  let point = (dot === -1 ? mantissa.length : dot) + exponent;
  let digits = dot === -1 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  let leading = 0;
  while (leading < digits.length - 1 && digits.charCodeAt(leading) === 48) leading++;
  digits = digits.slice(leading);
  point -= leading;
  let length = digits.length;
  while (length > 1 && digits.charCodeAt(length - 1) === 48) length--;
  digits = digits.slice(0, length);
  return digits === '0' ? { negative, digits, point: 1 } : { negative, digits, point };
}

function fixed({ negative, digits, point }: Decimal): string {
  let text: string;
  if (point <= 0) text = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) text = digits + '0'.repeat(point - digits.length);
  else text = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${text}` : text;
}

/** `%g`: the exponent form is used below 1e-4 and from 10**`threshold`. */
function general(decimal: Decimal, threshold: number): string {
  const exponent = decimal.point - 1;
  if (exponent >= -4 && exponent < threshold) return fixed(decimal);
  const { negative, digits } = decimal;
  const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
  const power = Math.abs(exponent).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${mantissa}e${exponent < 0 ? '-' : '+'}${power}`;
}

/** Rounds to 17 significant digits, ties to even. `toPrecision` rounds ties away from zero. */
function seventeenDigits(value: number): string {
  const rounded = value.toPrecision(17);
  if (/5(?:e|$)/.test(value.toPrecision(18))) {
    const all = decimalOf(value.toPrecision(100)).digits;
    if (all.length === 18 && all.charCodeAt(17) === 53 && all.charCodeAt(16) % 2 === 0) {
      const down = decimalOf(value.toPrecision(100));
      return general({ ...down, digits: down.digits.slice(0, 17) }, 1000);
    }
  }
  return rounded;
}

/** Go's `%.17g`. */
export function formatPrecise(value: number): string {
  return general(decimalOf(seventeenDigits(value)), 17);
}

/** All digits of a whole number, however large: Go's `%.0f`. */
export function formatInteger(value: number): string {
  if (Object.is(value, -0)) return '-0';
  return Number.isSafeInteger(value) ? String(value) : BigInt(value).toString();
}

/** A number the way Jsonnet writes it to JSON. */
export function formatNumber(value: number): string {
  return Number.isInteger(value) ? formatInteger(value) : formatPrecise(value);
}

/** The shortest digits that read back as the same number, never with an exponent: Go's `'f', -1`. */
export function formatShortest(value: number): string {
  if (Object.is(value, -0)) return '-0';
  const text = String(value);
  return text.includes('e') ? fixed(decimalOf(text)) : text;
}

/** Go's `%v` for a float64, used in error messages. */
export function formatVerbose(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  if (Object.is(value, -0)) return '-0';
  return general(decimalOf(String(value)), 6);
}

/** Go's `%f`: six decimals, ties to even. `toFixed` rounds ties away from zero. */
export function formatSixDecimals(value: number): string {
  if (Number.isInteger(value)) return `${formatInteger(value)}.000000`;
  const all = value.toFixed(100);
  const cut = all.indexOf('.') + 7;
  const tie = /^50*$/.test(all.slice(cut)) && all.charCodeAt(cut - 1) % 2 === 0;
  return tie ? all.slice(0, cut) : value.toFixed(6);
}

/**
 * Go's `int(x)` on amd64: the fraction is cut off, and numbers outside the range of a 64-bit integer
 * become the smallest one.
 */
export function truncateToInt64(value: number): number {
  if (!(Math.abs(value) < 2 ** 63)) return -(2 ** 63);
  return Math.trunc(value) + 0;
}
