/**
 * Elementary functions with the algorithms of Go's `math` package.
 *
 * `Math.sin` and friends may differ from Go in the last bit, and Jsonnet prints 17 significant digits, so the
 * difference would be visible in generated manifests. These are ports of Go's portable code (BSD licence; the
 * trigonometric functions derive from the Cephes library, the logarithm from FreeBSD's msun) and, for `exp`,
 * `log` and `hypot`, of the variants Go uses on amd64 processors with FMA.
 */

const PI = Math.PI;
const view = new DataView(new ArrayBuffer(8));

function toBits(value: number): bigint {
  view.setFloat64(0, value);
  return view.getBigUint64(0);
}

function fromBits(bits: bigint): number {
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
}

const MANTISSA_BITS = 52n;
const MANTISSA_MASK = (1n << MANTISSA_BITS) - 1n;

function isNegative(value: number): boolean {
  return value < 0 || Object.is(value, -0);
}

function copySign(magnitude: number, sign: number): number {
  return isNegative(magnitude) === isNegative(sign) ? magnitude : -magnitude;
}

/** Splits a number into a fraction in [0.5, 1) and a power of two. Zero, infinity and NaN have exponent 0. */
export function frexp(value: number): { fraction: number; exponent: number } {
  if (value === 0 || !Number.isFinite(value)) return { fraction: value, exponent: 0 };
  let normal = value;
  let exponent = 0;
  if (Math.abs(normal) < 2 ** -1022) {
    normal *= 2 ** 52;
    exponent = -52;
  }
  view.setFloat64(0, normal);
  const high = view.getUint32(0);
  exponent += ((high >>> 20) & 0x7ff) - 1022;
  view.setUint32(0, (high & 0x800fffff) | 0x3fe00000);
  return { fraction: view.getFloat64(0), exponent };
}

/** `fraction * 2**exponent`, rounded once. */
function ldexp(fraction: number, exponent: number): number {
  if (fraction === 0 || !Number.isFinite(fraction)) return fraction;
  const parts = frexp(fraction);
  // In Go's terms the unbiased exponent belongs to a mantissa in [1, 2).
  const power = parts.exponent - 1 + exponent;
  if (power < -1075) return copySign(0, fraction);
  if (power > 1023) return fraction < 0 ? -Infinity : Infinity;
  const mantissa = parts.fraction * 2;
  if (power < -1022) return mantissa * 2 ** (power + 53) * 2 ** -53;
  return mantissa * 2 ** power;
}

interface Exact {
  mantissa: bigint;
  exponent: number;
}

function exact(value: number): Exact {
  const bits = toBits(value);
  const biased = Number((bits >> MANTISSA_BITS) & 0x7ffn);
  const fraction = bits & MANTISSA_MASK;
  const magnitude = biased === 0 ? fraction : fraction | (1n << MANTISSA_BITS);
  return { mantissa: bits >> 63n ? -magnitude : magnitude, exponent: (biased === 0 ? 1 : biased) - 1075 };
}

/** `mantissa * 2**exponent` rounded once. Only for results in the normal range. */
function fromExact(mantissa: bigint, exponent: number): number {
  const magnitude = mantissa < 0n ? -mantissa : mantissa;
  const excess = magnitude.toString(16).length * 4 - 64;
  if (excess <= 0) return Number(mantissa) * 2 ** exponent;
  // Keep 61 to 64 bits, and record in the lowest one whether anything was cut off.
  const kept = magnitude >> BigInt(excess);
  const sticky = kept << BigInt(excess) === magnitude ? 0n : 1n;
  const rounded = Number(kept | sticky) * 2 ** (exponent + excess);
  return mantissa < 0n ? -rounded : rounded;
}

/** `a * b + c` with a single rounding. Only for results in the normal range. */
function fma(a: number, b: number, c: number): number {
  if (a === 0 || b === 0) return c;
  const x = exact(a);
  const y = exact(b);
  const z = exact(c);
  const exponent = x.exponent + y.exponent;
  const product = x.mantissa * y.mantissa;
  if (exponent <= z.exponent) {
    return fromExact(product + (z.mantissa << BigInt(z.exponent - exponent)), exponent);
  }
  return fromExact((product << BigInt(exponent - z.exponent)) + z.mantissa, z.exponent);
}

const LN2_UPPER = 0.693147180559663;
const LN2_LOWER = 2.8235290563031577e-13;
const EXP_OVERFLOW = 709.782712893384;
const EXP_TERMS = [
  0.0001984126984126984, 0.001388888888888889, 0.008333333333333333, 0.041666666666666664,
  0.16666666666666666, 0.5, 1,
];

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference < 0.5 || (difference === 0.5 && floor % 2 === 0)) return floor;
  return floor + 1;
}

/** Go's `math.Exp`. */
export function exp(x: number): number {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === -Infinity) return 0;
  if (x > EXP_OVERFLOW) return Infinity;
  const scaled = Math.LOG2E * x;
  if (scaled < -2147483648) return 0;
  const power = roundHalfEven(scaled);
  let reduced = fma(-power, LN2_UPPER, x);
  reduced = fma(-power, LN2_LOWER, reduced);
  reduced *= 0.0625;
  let sum = 0.0000248015873015873;
  for (const term of EXP_TERMS) sum = fma(sum, reduced, term);
  reduced *= sum;
  for (let i = 0; i < 3; i++) reduced *= reduced + 2;
  reduced = fma(reduced + 2, reduced, 1);
  const biased = power + 1023;
  if (biased >= 2047) return Infinity;
  if (biased > 0) return reduced * 2 ** power;
  if (biased < -52) return 0;
  return reduced * 2 ** (biased + 1022 - 1023) * 2 ** -1022;
}

/** Go's `math.Log`, the natural logarithm. */
export function log(x: number): number {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === 0) return -Infinity;
  if (x < 0) return Number.NaN;
  view.setFloat64(0, x);
  const high = view.getUint32(0);
  // The amd64 code does not normalize subnormal numbers, so neither does this.
  let k = ((high >>> 20) & 0x7ff) - 1022;
  view.setUint32(0, (high & 0x000fffff) | 0x3fe00000);
  let fraction = view.getFloat64(0);
  if (fraction <= Math.SQRT1_2) {
    k -= 1;
    fraction *= 2;
  }
  const f = fraction - 1;
  const s = f / (2 + f);
  const s2 = s * s;
  const s4 = s2 * s2;
  const t1 =
    s2 *
    (0.6666666666666735 + s4 * (0.2857142874366239 + s4 * (0.1818357216161805 + s4 * 0.14798198605116586)));
  const t2 = s4 * (0.3999999999940942 + s4 * (0.22222198432149784 + s4 * 0.15313837699209373));
  const r = t1 + t2;
  const hfsq = 0.5 * f * f;
  return k * 0.6931471803691238 - (hfsq - (s * (hfsq + r) + k * 1.9082149292705877e-10) - f);
}

/** Go's `math.Hypot`. */
export function hypot(p: number, q: number): number {
  const a = Math.abs(p);
  const b = Math.abs(q);
  if (a === Infinity || b === Infinity) return Infinity;
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  if (a === 0 && b === 0) return 0;
  const larger = Math.max(a, b);
  const ratio = Math.min(a, b) / larger;
  return larger * Math.sqrt(1 + ratio * ratio);
}

/** Go's `math.Pow`. */
export function pow(x: number, y: number): number {
  if (y === 0 || x === 1) return 1;
  if (y === 1) return x;
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
  // The special cases for zeros and infinities are those of IEEE 754, which JavaScript shares except for
  // (-1) ** Infinity.
  if (x === 0 || !Number.isFinite(x)) return x ** y;
  if (!Number.isFinite(y)) return x === -1 ? 1 : x ** y;
  if (y === 0.5) return Math.sqrt(x);
  if (y === -0.5) return 1 / Math.sqrt(x);

  const magnitude = Math.abs(y);
  let whole = Math.trunc(magnitude);
  let fraction = magnitude - whole;
  if (fraction !== 0 && x < 0) return Number.NaN;
  if (whole >= 2 ** 63) {
    if (x === -1) return 1;
    return Math.abs(x) < 1 === y > 0 ? 0 : Infinity;
  }
  let result = 1;
  let resultExponent = 0;
  if (fraction !== 0) {
    if (fraction > 0.5) {
      fraction--;
      whole++;
    }
    result = exp(fraction * log(x));
  }
  let { fraction: base, exponent: baseExponent } = frexp(x);
  for (let i = whole; i !== 0; i = Math.floor(i / 2)) {
    if (baseExponent < -4096 || baseExponent > 4096) {
      resultExponent += baseExponent;
      break;
    }
    if (i % 2 === 1) {
      result *= base;
      resultExponent += baseExponent;
    }
    base *= base;
    baseExponent *= 2;
    if (base < 0.5) {
      base += base;
      baseExponent--;
    }
  }
  if (y < 0) {
    result = 1 / result;
    resultExponent = -resultExponent;
  }
  return ldexp(result, resultExponent);
}

const PI4A = 0.7853981256484985;
const PI4B = 3.774894707930798e-8;
const PI4C = 2.6951514290790595e-15;
const REDUCE_THRESHOLD = 2 ** 29;
/** The binary digits of 4/pi, with one digit before the binary point. */
const FOUR_OVER_PI = BigInt(
  `0x1${[
    '45f306dc9c882a53',
    'f84eafa3ea69bb81',
    'b6c52b3278872083',
    'fca2c757bd778ac3',
    '6e48dc74849ba5c0',
    '0c925dd413a32439',
    'fc3bd63962534e7d',
    'd1046bea5d768909',
    'd338e04d68befc82',
    '7323ac7306a673e9',
    '3908bf177bf25076',
    '3ff12fffbc0b301f',
    'de5e2316b414da3e',
    'da6cfd9e4f96136e',
    '9e8c7ecd3cbfd45a',
    'ea4f758fd7cbe2f6',
    '7a0e73ef14a525d4',
    'd7f6bf623f1aba10',
    'ac06608df8f6d757',
  ].join('')}`,
);
const FOUR_OVER_PI_FRACTION_BITS = 19 * 64;
const U64 = (1n << 64n) - 1n;

/** The octant (modulo 8, made even) and the remainder of a non-negative argument. */
function reduceOctant(x: number): { octant: number; z: number } {
  if (x < REDUCE_THRESHOLD) {
    let octant = Math.trunc(x * (4 / PI));
    if (octant % 2 === 1) octant++;
    return { octant: octant % 8, z: x - octant * PI4A - octant * PI4B - octant * PI4C };
  }
  const { mantissa, exponent } = exact(x);
  // Three 64-bit digits of 4/pi, chosen so that the leading digit of the product has weight 2**-61.
  const bitOffset = exponent + 61;
  const window = (skip: number): bigint => {
    // Bits [bitOffset + skip, bitOffset + skip + 64) of the table, whose first 64-bit digit is the integer 1.
    const shift = FOUR_OVER_PI_FRACTION_BITS + 64 - (bitOffset + skip) - 64;
    return (shift >= 0 ? FOUR_OVER_PI >> BigInt(shift) : FOUR_OVER_PI << BigInt(-shift)) & U64;
  };
  const z2hi = (window(128) * mantissa) >> 64n;
  const middle = window(64) * mantissa;
  const low = (middle & U64) + z2hi;
  const lo = low & U64;
  let hi = (((window(0) * mantissa) & U64) + (middle >> 64n) + (low >> 64n)) & U64;
  let octant = Number(hi >> 61n);
  hi = ((hi << 3n) | (lo >> 61n)) & U64;
  let leading = 0;
  while (leading < 64 && ((hi >> BigInt(63 - leading)) & 1n) === 0n) leading++;
  const drop = BigInt(leading + 1);
  let bits = (((hi << drop) & U64) | (lo >> (64n - drop))) >> 12n;
  bits |= BigInt(1023 - (leading + 1)) << MANTISSA_BITS;
  let z = fromBits(bits);
  if (octant % 2 === 1) {
    octant = (octant + 1) % 8;
    z--;
  }
  return { octant, z: z * (PI / 4) };
}

function sinSeries(z: number): number {
  const zz = z * z;
  return (
    z +
    z *
      zz *
      (((((1.5896230157654656e-10 * zz + -2.5050747762857807e-8) * zz + 0.0000027557313621385722) * zz +
        -0.0001984126982958954) *
        zz +
        0.008333333333322118) *
        zz +
        -0.1666666666666663)
  );
}

function cosSeries(z: number): number {
  const zz = z * z;
  return (
    1 -
    0.5 * zz +
    zz *
      zz *
      (((((-1.1358536521387682e-11 * zz + 2.087570084197473e-9) * zz + -2.755731417929674e-7) * zz +
        0.000024801587288851704) *
        zz +
        -0.0013888888888873056) *
        zz +
        0.041666666666666595)
  );
}

/** Go's `math.Cos`. */
export function cos(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  let { octant, z } = reduceOctant(Math.abs(x));
  let negative = false;
  if (octant > 3) {
    octant -= 4;
    negative = true;
  }
  if (octant > 1) negative = !negative;
  const y = octant === 2 ? sinSeries(z) : cosSeries(z);
  return negative ? -y : y;
}

/** Go's `math.Sin`. */
export function sin(x: number): number {
  if (x === 0 || Number.isNaN(x)) return x;
  if (!Number.isFinite(x)) return Number.NaN;
  let negative = x < 0;
  let { octant, z } = reduceOctant(Math.abs(x));
  if (octant > 3) {
    octant -= 4;
    negative = !negative;
  }
  const y = octant === 2 ? cosSeries(z) : sinSeries(z);
  return negative ? -y : y;
}

/** Go's `math.Tan`. */
export function tan(x: number): number {
  if (x === 0 || Number.isNaN(x)) return x;
  if (!Number.isFinite(x)) return Number.NaN;
  const { octant, z } = reduceOctant(Math.abs(x));
  const zz = z * z;
  let y = z;
  if (zz > 1e-14) {
    y =
      z +
      z *
        ((zz * ((-13093.693918138379 * zz + 1153516.6483858742) * zz + -17956525.197648488)) /
          ((((zz + 13681.296347069296) * zz + -1320892.3444021097) * zz + 25008380.18233579) * zz +
            -53869575.592945464));
  }
  if (octant % 4 === 2) y = -1 / y;
  return x < 0 ? -y : y;
}

function atanSeries(x: number): number {
  const z = x * x;
  const ratio =
    (z *
      ((((-0.8750608600031904 * z + -16.157537187333652) * z + -75.00855792314705) * z +
        -122.88666844901361) *
        z +
        -64.85021904942025)) /
    (((((z + 24.858464901423062) * z + 165.02700983169885) * z + 432.88106049129027) * z +
      485.3903996359137) *
      z +
      194.5506571482614);
  return x * ratio + x;
}

const PI_2_REST = 6.123233995736766e-17;

function atanPositive(x: number): number {
  if (x <= 0.66) return atanSeries(x);
  if (x > 2.414213562373095) return PI / 2 - atanSeries(1 / x) + PI_2_REST;
  return PI / 4 + atanSeries((x - 1) / (x + 1)) + 0.5 * PI_2_REST;
}

/** Go's `math.Atan`. */
export function atan(x: number): number {
  if (x === 0 || Number.isNaN(x)) return x;
  return x > 0 ? atanPositive(x) : -atanPositive(-x);
}

/** Go's `math.Asin`. */
export function asin(x: number): number {
  if (x === 0 || Number.isNaN(x)) return x;
  const positive = Math.abs(x);
  if (positive > 1) return Number.NaN;
  const root = Math.sqrt(1 - positive * positive);
  const y = positive > 0.7 ? PI / 2 - atanPositive(root / positive) : atanPositive(positive / root);
  return x < 0 ? -y : y;
}

/** Go's `math.Acos`. */
export function acos(x: number): number {
  return PI / 2 - asin(x);
}

/** Go's `math.Atan2`. */
export function atan2(y: number, x: number): number {
  if (Number.isNaN(y) || Number.isNaN(x)) return Number.NaN;
  if (y === 0) return copySign(isNegative(x) ? PI : 0, y);
  if (x === 0) return copySign(PI / 2, y);
  if (x === Infinity) return copySign(Number.isFinite(y) ? 0 : PI / 4, y);
  if (x === -Infinity) return copySign(Number.isFinite(y) ? PI : (3 * PI) / 4, y);
  if (!Number.isFinite(y)) return copySign(PI / 2, y);
  const q = atan(y / x);
  if (x >= 0) return q;
  return q <= 0 ? q + PI : q - PI;
}

/** Go's `math.Round`: half away from zero. */
export function round(x: number): number {
  const whole = Math.trunc(x);
  return Math.abs(x - whole) >= 0.5 ? whole + Math.sign(x) : whole;
}
