/**
 * Number parsing and formatting with the semantics of Go's `strconv`, which gopher-lua uses for every conversion
 * between Lua strings and numbers. They differ from C's `strtod` and `%.14g`: `tostring(1234567.5)` is
 * `1.2345675e+06` and `tonumber("1e5")` is `nil`.
 */

const TWO_63 = 2 ** 63;

/** Converts a double to a Go `int` the way amd64 does: truncation, and the minimum integer when out of range. */
export function toInt(value: number): number {
  if (value >= -TWO_63 && value < TWO_63) {
    return Math.trunc(value) + 0;
  }
  return -TWO_63;
}

/** gopher-lua's integer test: the value survives a round trip through int64. */
export function isInteger(value: number): boolean {
  return Number.isInteger(value) && value >= -TWO_63 && value < TWO_63;
}

/** Formats an integral double exactly, as Go prints an int64. */
export function formatInteger(value: number): string {
  if (Number.isSafeInteger(value)) {
    return value === 0 ? '0' : String(value);
  }
  return BigInt(value).toString();
}

/** Go's exponent notation has a sign and at least two digits. */
export function goExponent(exponent: number): string {
  const magnitude = Math.abs(exponent);
  return `e${exponent < 0 ? '-' : '+'}${magnitude < 10 ? '0' : ''}${magnitude}`;
}

/** Formats a double like Go's `%g`: shortest digits that round-trip, exponent form below 1e-4 and from 1e6 on. */
export function formatFloat(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Number.POSITIVE_INFINITY) {
    return '+Inf';
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return '-Inf';
  }
  if (value === 0) {
    return Object.is(value, -0) ? '-0' : '0';
  }
  const scientific = value.toExponential();
  const split = scientific.indexOf('e');
  const exponent = Number(scientific.slice(split + 1));
  return exponent < -4 || exponent >= 6 ? scientific.slice(0, split) + goExponent(exponent) : String(value);
}

/** `tostring` of a Lua number. */
export function formatNumber(value: number): string {
  return isInteger(value) ? formatInteger(value) : formatFloat(value);
}

const DIGIT = (code: number): number => {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  const lower = code | 32;
  return lower >= 97 && lower <= 122 ? lower - 87 : 99;
};

/** Go's rule for underscores in numbers: only between digits, or between a base prefix and a digit. */
function underscoresAreValid(text: string): boolean {
  let start = text.startsWith('-') || text.startsWith('+') ? 1 : 0;
  let saw = '^';
  let hex = false;
  if (/^0[box]/i.test(text.slice(start, start + 2))) {
    hex = (text.charCodeAt(start + 1) | 32) === 120;
    start += 2;
    saw = '0';
  }
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (DIGIT(code) < (hex ? 16 : 10)) {
      saw = '0';
    } else if (code === 95) {
      if (saw !== '0') {
        return false;
      }
      saw = '_';
    } else {
      if (saw === '_') {
        return false;
      }
      saw = '!';
    }
  }
  return saw !== '_';
}

/** `strconv.ParseInt(text, base, 64)` as a double, or undefined when Go returns an error. */
export function parseGoInt(text: string, base: number): number | undefined {
  let start = 0;
  let negative = false;
  const first = text.charCodeAt(0);
  if (first === 43 || first === 45) {
    negative = first === 45;
    start = 1;
  }
  const digits = text.slice(start);
  if (digits === '') {
    return undefined;
  }
  let radix = base;
  let from = 0;
  if (base === 0) {
    radix = 10;
    if (digits.charCodeAt(0) === 48) {
      const prefix = digits.length >= 3 ? digits.charCodeAt(1) | 32 : 0;
      from = 2;
      if (prefix === 98) {
        radix = 2;
      } else if (prefix === 111) {
        radix = 8;
      } else if (prefix === 120) {
        radix = 16;
      } else {
        radix = 8;
        from = 1;
      }
    }
  } else if (base < 2 || base > 36) {
    return undefined;
  }
  let value = 0;
  let underscores = false;
  let clean = '';
  let exact = true;
  for (let i = from; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    if (code === 95 && base === 0) {
      underscores = true;
      continue;
    }
    const digit = DIGIT(code);
    if (digit >= radix) {
      return undefined;
    }
    value = value * radix + digit;
    if (value > Number.MAX_SAFE_INTEGER) {
      exact = false;
      if (value > 2 * TWO_63) {
        return undefined;
      }
    }
  }
  if (underscores && !underscoresAreValid(digits)) {
    return undefined;
  }
  if (!exact) {
    clean = digits.slice(from).replaceAll('_', '');
    let big = 0n;
    const bigRadix = BigInt(radix);
    for (let i = 0; i < clean.length; i++) {
      big = big * bigRadix + BigInt(DIGIT(clean.charCodeAt(i)));
    }
    const limit = 1n << 63n;
    if (negative ? big > limit : big >= limit) {
      return undefined;
    }
    value = Number(big);
  }
  return negative && value !== 0 ? -value : value;
}

const HEX_FLOAT = /^([+-]?)0[xX]([0-9a-fA-F_]*)(?:\.([0-9a-fA-F_]*))?[pP]([+-]?[0-9][0-9_]*)$/;
const SPECIAL_FLOAT = /^(?:([+-]?)inf(?:inity)?|nan)$/i;

/** Checks the syntax of a decimal float. A loop, because a regular expression would backtrack quadratically. */
function isDecimalFloat(text: string): boolean {
  let i = text.startsWith('-') || text.startsWith('+') ? 1 : 0;
  let digits = 0;
  let dots = 0;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      digits++;
    } else if (code === 46) {
      if (++dots > 1) {
        return false;
      }
    } else if (code !== 95) {
      break;
    }
  }
  if (digits === 0) {
    return false;
  }
  if (i === text.length) {
    return true;
  }
  if ((text.charCodeAt(i) | 32) !== 101) {
    return false;
  }
  i++;
  const sign = text.charCodeAt(i);
  if (sign === 43 || sign === 45) {
    i++;
  }
  const start = i;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!(code >= 48 && code <= 57) && (code !== 95 || i === start)) {
      return false;
    }
  }
  return i > start;
}

/** `strconv.ParseFloat(text, 64)`, or undefined when Go returns an error (including out of range). */
export function parseGoFloat(text: string): number | undefined {
  if (isDecimalFloat(text)) {
    let digits = text;
    if (text.includes('_')) {
      if (!underscoresAreValid(text)) {
        return undefined;
      }
      digits = text.replaceAll('_', '');
    }
    const value = Number(digits);
    return Number.isFinite(value) ? value : undefined;
  }
  const special = SPECIAL_FLOAT.exec(text);
  if (special !== null) {
    if (special[1] === undefined) {
      return Number.NaN;
    }
    return special[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  const hex = HEX_FLOAT.exec(text);
  return hex === null ? undefined : parseHexFloat(text, hex);
}

function parseHexFloat(text: string, parts: RegExpExecArray): number | undefined {
  if (text.includes('_') && !underscoresAreValid(text)) {
    return undefined;
  }
  const whole = (parts[2] ?? '').replaceAll('_', '');
  const fraction = (parts[3] ?? '').replaceAll('_', '');
  if (whole === '' && fraction === '') {
    return undefined;
  }
  let mantissa = BigInt(`0x${whole}${fraction}`);
  if (mantissa === 0n) {
    return parts[1] === '-' ? -0 : 0;
  }
  let exponent = Math.max(-100000, Math.min(100000, Number((parts[4] ?? '0').replaceAll('_', ''))));
  exponent -= fraction.length * 4;
  // Keep 64 significant bits plus a sticky bit, so that the conversion below rounds once and correctly.
  const bits = mantissa.toString(2).length;
  if (bits > 65) {
    const shift = BigInt(bits - 65);
    const sticky = (mantissa & ((1n << shift) - 1n)) !== 0n;
    mantissa = (mantissa >> shift) | (sticky ? 1n : 0n);
    exponent += bits - 65;
  }
  const magnitude = mantissa.toString(2).length + exponent;
  let value: number;
  if (magnitude > 1025) {
    return undefined;
  }
  if (magnitude < -1080) {
    value = 0;
  } else if (magnitude > -1021) {
    value = Number(mantissa) * 2 ** Math.trunc(exponent / 2) * 2 ** (exponent - Math.trunc(exponent / 2));
  } else {
    // Subnormal: round in integer space, where the least significant unit is 2^-1074.
    const drop = BigInt(-1074 - exponent);
    let units = drop > 0n ? mantissa >> drop : mantissa << -drop;
    if (drop > 0n) {
      const rest = mantissa & ((1n << drop) - 1n);
      const half = 1n << (drop - 1n);
      if (rest > half || (rest === half && (units & 1n) === 1n)) {
        units += 1n;
      }
    }
    value = Number(units) * Number.MIN_VALUE;
  }
  if (!Number.isFinite(value)) {
    return undefined;
  }
  return parts[1] === '-' ? -value : value;
}

const isBlank = (code: number): boolean => code === 32 || code === 9 || code === 10;

function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isBlank(text.charCodeAt(start))) {
    start++;
  }
  while (end > start && isBlank(text.charCodeAt(end - 1))) {
    end--;
  }
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

/** gopher-lua's `parseNumber`: the conversion used by arithmetic on strings and by number literals. */
export function parseNumber(text: string): number | undefined {
  const trimmed = trimBlanks(text);
  return parseGoInt(trimmed, 0) ?? parseGoFloat(trimmed);
}

/** `tonumber` for a string argument. `base` is undefined when the script gave none. */
export function toNumberWithBase(text: string, base: number | undefined): number | undefined {
  const trimmed = trimBlanks(text);
  if (trimmed.includes('.')) {
    return parseGoFloat(trimmed);
  }
  if (base === undefined && /^0x/i.test(trimmed)) {
    return parseGoInt(trimmed.slice(2), 16);
  }
  return parseGoInt(trimmed, base ?? 10);
}

/** gopher-lua's modulo: the result takes the sign of the divisor. */
export function luaModulo(lhs: number, rhs: number): number {
  const value = lhs % rhs;
  return (rhs > 0 && value < 0) || (rhs < 0 && value > 0) ? value + rhs : value;
}

const FLOAT_VIEW = new DataView(new ArrayBuffer(8));

/** Splits a double into a fraction in [0.5, 1) and a power of two. */
export function frexp(value: number): [number, number] {
  if (value === 0 || !Number.isFinite(value)) {
    return [value, 0];
  }
  let scaled = value;
  let offset = 0;
  if (Math.abs(value) < 2.2250738585072014e-308) {
    scaled = value * 2 ** 52;
    offset = -52;
  }
  FLOAT_VIEW.setFloat64(0, scaled);
  const high = FLOAT_VIEW.getUint32(0);
  const exponent = ((high >>> 20) & 0x7ff) - 1022;
  FLOAT_VIEW.setUint32(0, ((high & 0x800fffff) | 0x3fe00000) >>> 0);
  return [FLOAT_VIEW.getFloat64(0), exponent + offset];
}

/** Multiplies a fraction by a power of two, rounding once. */
export function ldexp(fraction: number, exponent: number): number {
  if (fraction === 0 || !Number.isFinite(fraction)) {
    return fraction;
  }
  const [normal, own] = frexp(fraction);
  const total = own + exponent;
  if (total < -1075) {
    return fraction < 0 ? -0 : 0;
  }
  if (total > 1024) {
    return fraction < 0 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  if (total >= -1021) {
    return normal * 2 ** (total - 1) * 2;
  }
  return normal * 2 ** (total + 53) * 2 ** -53;
}

/** Port of Go's `math.Pow`, whose results can differ from `Math.pow` in the last digit. */
export function goPow(x: number, y: number): number {
  if (y === 0 || x === 1) {
    return 1;
  }
  if (y === 1) {
    return x;
  }
  if (Number.isNaN(x) || Number.isNaN(y)) {
    return Number.NaN;
  }
  if (x === 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
    return x === -1 ? 1 : x ** y;
  }
  if (y === 0.5) {
    return Math.sqrt(x);
  }
  if (y === -0.5) {
    return 1 / Math.sqrt(x);
  }
  const magnitude = Math.abs(y);
  let whole = Math.trunc(magnitude);
  let part = magnitude - whole;
  if (part !== 0 && x < 0) {
    return Number.NaN;
  }
  if (whole >= TWO_63) {
    if (x === -1) {
      return 1;
    }
    return Math.abs(x) < 1 === y > 0 ? 0 : Number.POSITIVE_INFINITY;
  }
  let result = 1;
  let exponent = 0;
  if (part !== 0) {
    if (part > 0.5) {
      part--;
      whole++;
    }
    result = Math.exp(part * Math.log(x));
  }
  let [square, squareExponent] = frexp(x);
  for (let i = whole; i !== 0; i = Math.floor(i / 2)) {
    if (squareExponent < -4096 || squareExponent > 4096) {
      exponent += squareExponent;
      break;
    }
    if (i % 2 === 1) {
      result *= square;
      exponent += squareExponent;
    }
    square *= square;
    squareExponent *= 2;
    if (square < 0.5) {
      square += square;
      squareExponent--;
    }
  }
  if (y < 0) {
    result = 1 / result;
    exponent = -exponent;
  }
  return ldexp(result, exponent);
}
