/**
 * Mathematical functions with the algorithms of Go's `math` package.
 *
 * `Math.sin` and `Math.pow` may differ from Go in the last digit, and that digit is visible in the output of a
 * jq or expr expression. The algorithms and coefficients come from the Go standard library (BSD license,
 * Copyright The Go Authors), which took them from the Cephes library and from FreeBSD's msun.
 */

const { abs, floor, PI, sqrt, trunc } = Math;

const view = new DataView(new ArrayBuffer(8));

const toBits = (x: number): bigint => {
  view.setFloat64(0, x);
  return view.getBigUint64(0);
};

const fromBits = (bits: bigint): number => {
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
};

/** Evaluates a polynomial; coefficients from the highest power to the constant. */
export function polynomial(x: number, coefficients: readonly number[]): number {
  let result = 0;
  for (const c of coefficients) result = result * x + c;
  return result;
}

export const copySign = (x: number, sign: number): number =>
  sign < 0 || Object.is(sign, -0) ? -abs(x) : abs(x);

/** Splits into a fraction in [0.5, 1) and a power of two. */
export function frexp(x: number): [fraction: number, exponent: number] {
  if (x === 0 || !Number.isFinite(x)) return [x, 0];
  let value = x;
  let exponent = 0;
  if (abs(x) < 2.2250738585072014e-308) {
    value *= 2 ** 52;
    exponent = -52;
  }
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  exponent += ((high >>> 20) & 0x7ff) - 1022;
  view.setUint32(0, (high & 0x800fffff) | (1022 << 20));
  return [view.getFloat64(0), exponent];
}

/** `fraction * 2 ** exponent`, rounded once. */
export function ldexp(fraction: number, exponent: number): number {
  if (fraction === 0 || !Number.isFinite(fraction)) return fraction;
  const [normalized, own] = frexp(fraction);
  const total = exponent + own;
  if (total < -1074) return copySign(0, fraction);
  if (total > 1024) return copySign(Number.POSITIVE_INFINITY, fraction);
  // Two steps keep the factors in range; only the second one can round.
  return total < -1021 ? normalized * 2 ** (total + 53) * 2 ** -53 : normalized * 2 * 2 ** (total - 1);
}

/** Rounds half away from zero. */
export const round = (x: number): number => copySign(floor(abs(x) + (abs(x) % 1 >= 0.5 ? 1 : 0)), x);

/** Rounds half to even. */
export function roundToEven(x: number): number {
  const whole = floor(abs(x));
  const rest = abs(x) - whole;
  const up = rest > 0.5 || (rest === 0.5 && whole % 2 === 1);
  return copySign(up ? whole + 1 : whole, x);
}

export function log(x: number): number {
  if (Number.isNaN(x) || x === Number.POSITIVE_INFINITY) return x;
  if (x < 0) return Number.NaN;
  if (x === 0) return Number.NEGATIVE_INFINITY;
  let [f, k] = frexp(x);
  if (f < Math.SQRT1_2) {
    f *= 2;
    k--;
  }
  f -= 1;
  const s = f / (2 + f);
  const s2 = s * s;
  const s4 = s2 * s2;
  const t1 =
    s2 * polynomial(s4, [0.14798198605116586, 0.1818357216161805, 0.2857142874366239, 0.6666666666666735]);
  const t2 = s4 * polynomial(s4, [0.15313837699209373, 0.22222198432149784, 0.3999999999940942]);
  const half = 0.5 * f * f;
  return k * 0.6931471803691238 - (half - (s * (half + t1 + t2) + k * 1.9082149292705877e-10) - f);
}

/**
 * The exponential function. This is the algorithm of Go's amd64 assembly with fused multiply-add, which
 * differs from `Math.exp` in the last digit for some arguments.
 */
export function exp(x: number): number {
  if (Number.isNaN(x) || x === Number.POSITIVE_INFINITY) return x;
  if (x > 7.09782712893384e2) return Number.POSITIVE_INFINITY;
  if (x < -1000) return 0;
  const k = roundToEven(x * Math.LOG2E);
  const reduced = fma(-k, 2.8235290563031577e-13, fma(-k, 0.693147180559663, x)) * 0.0625;
  let sum = 1 / 40320;
  for (const c of [1 / 5040, 1 / 720, 1 / 120, 1 / 24, 1 / 6, 0.5, 1]) sum = fma(sum, reduced, c);
  // exp(16 y) - 1 from exp(y) - 1 by squaring four times.
  let result = reduced * sum;
  for (let i = 0; i < 3; i++) result *= result + 2;
  result = fma(result, result + 2, 1);
  if (k <= -1023) return k < -1075 ? 0 : result * 2 ** (k + 1022) * 2 ** -1022;
  return result * 2 ** Math.min(k, 1023) * (k === 1024 ? 2 : 1);
}

export const log10 = (x: number): number => log(x) * Math.LOG10E;

export function log2(x: number): number {
  const [fraction, exponent] = frexp(x);
  // Exact for powers of two.
  return fraction === 0.5 ? exponent - 1 : log(fraction) * Math.LOG2E + exponent;
}

export function logb(x: number): number {
  if (x === 0) return Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(x)) return abs(x);
  return frexp(x)[1] - 1;
}

export function exp2(x: number): number {
  if (Number.isNaN(x)) return x;
  if (x > 1023.9999999999999) return Number.POSITIVE_INFINITY;
  if (x < -1074) return 0;
  const k = trunc(x + (x > 0 ? 0.5 : -0.5));
  const t = x - k;
  const hi = t * 0.6931471803691238;
  const lo = -t * 1.9082149292705877e-10;
  const r = hi - lo;
  const square = r * r;
  const c =
    r -
    square *
      polynomial(
        square,
        [
          4.1381367970572385e-8, -1.6533902205465252e-6, 6.613756321437934e-5, -0.0027777777777015593,
          0.16666666666666666,
        ],
      );
  return ldexp(1 - (lo - (r * c) / (2 - c) - hi), k);
}

const isOddInteger = (x: number): boolean => abs(x) < 2 ** 53 && x % 2 !== 0 && Number.isInteger(x);

export function pow(x: number, y: number): number {
  if (y === 0 || x === 1) return 1;
  if (y === 1) return x;
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
  if (x === 0) {
    if (y < 0) return copySign(Number.POSITIVE_INFINITY, isOddInteger(y) ? x : 1);
    return isOddInteger(y) ? x : 0;
  }
  if (!Number.isFinite(y)) {
    if (x === -1) return 1;
    return abs(x) < 1 === y > 0 ? 0 : Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(x)) {
    if (x < 0) return pow(1 / x, -y);
    return y < 0 ? 0 : Number.POSITIVE_INFINITY;
  }
  if (y === 0.5) return sqrt(x);
  if (y === -0.5) return 1 / sqrt(x);

  let whole = floor(abs(y));
  let fraction = abs(y) - whole;
  if (fraction !== 0 && x < 0) return Number.NaN;
  if (whole >= 2 ** 63) {
    if (x === -1) return 1;
    return abs(x) < 1 === y > 0 ? 0 : Number.POSITIVE_INFINITY;
  }
  // The answer is `result * 2 ** exponent`.
  let result = 1;
  let exponent = 0;
  if (fraction !== 0) {
    if (fraction > 0.5) {
      fraction--;
      whole++;
    }
    result = exp(fraction * log(x));
  }
  // Multiplies the powers x ** 1, x ** 2, x ** 4, ... that `whole` is made of.
  let [power, powerExponent] = frexp(x);
  for (let i = whole; i !== 0; i = floor(i / 2)) {
    if (abs(powerExponent) > 4096) {
      exponent += powerExponent;
      break;
    }
    if (i % 2 === 1) {
      result *= power;
      exponent += powerExponent;
    }
    power *= power;
    powerExponent *= 2;
    if (power < 0.5) {
      power += power;
      powerExponent--;
    }
  }
  return y < 0 ? ldexp(1 / result, -exponent) : ldexp(result, exponent);
}

/** Digits of 4/pi, 64 bits each. */
const FOUR_OVER_PI = [
  '0000000000000001',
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
];

/** Reduces a positive angle to [-pi/4, pi/4]; `octant` counts the multiples of pi/4 taken away, modulo 8. */
function reduceAngle(x: number): { octant: number; rest: number } {
  if (x < 2 ** 29) {
    let octant = floor(x * (4 / PI));
    if (octant % 2 === 1) octant++;
    const rest =
      x - octant * 0.7853981256484985 - octant * 3.774894707930798e-8 - octant * 2.6951514290790595e-15;
    return { octant: octant % 8, rest };
  }
  // Payne-Hanek: multiplies the mantissa with the digits of 4/pi that matter for the result.
  const bits = toBits(x);
  const exponent = Number((bits >> 52n) & 0x7ffn) - 1023 - 52;
  const mantissa = (bits & 0xfffffffffffffn) | (1n << 52n);
  const digit = floor((exponent + 61) / 64);
  const shift = BigInt((exponent + 61) % 64);
  const digits = BigInt(`0x${FOUR_OVER_PI.slice(digit, digit + 4).join('')}`);
  const window = (digits >> (64n - shift)) & ((1n << 192n) - 1n);
  // Go adds the high half of the lowest product and drops its low half.
  const low = ((window & 0xffffffffffffffffn) * mantissa) >> 64n;
  const product = ((window >> 64n) * mantissa + low) & ((1n << 128n) - 1n);
  let octant = Number(product >> 125n);
  const fraction = (product << 3n) & ((1n << 128n) - 1n);
  const zeros = 128 - fraction.toString(2).length;
  const shifted = (fraction << BigInt(zeros + 1)) & ((1n << 128n) - 1n);
  let rest = fromBits((BigInt(1023 - (zeros + 1)) << 52n) | (shifted >> 76n));
  if (octant % 2 === 1) {
    octant = (octant + 1) % 8;
    rest--;
  }
  return { octant, rest: rest * (PI / 4) };
}

const sineSeries = (z: number): number => {
  const zz = z * z;
  return (
    z +
    z *
      zz *
      polynomial(
        zz,
        [
          1.5896230157654656e-10, -2.5050747762857807e-8, 2.7557313621385722e-6, -0.0001984126982958954,
          0.008333333333322118, -0.1666666666666663,
        ],
      )
  );
};

const cosineSeries = (z: number): number => {
  const zz = z * z;
  return (
    1 -
    0.5 * zz +
    zz *
      zz *
      polynomial(
        zz,
        [
          -1.1358536521387682e-11, 2.087570084197473e-9, -2.755731417929674e-7, 2.4801587288851704e-5,
          -0.0013888888888873056, 0.041666666666666595,
        ],
      )
  );
};

export function sin(x: number): number {
  if (x === 0) return x;
  if (!Number.isFinite(x)) return Number.NaN;
  const { octant, rest } = reduceAngle(abs(x));
  const value = octant % 4 === 2 ? cosineSeries(rest) : sineSeries(rest);
  return octant > 3 !== x < 0 ? -value : value;
}

export function cos(x: number): number {
  if (!Number.isFinite(x)) return Number.NaN;
  const { octant, rest } = reduceAngle(abs(x));
  const value = octant % 4 === 2 ? sineSeries(rest) : cosineSeries(rest);
  return octant === 2 || octant === 4 ? -value : value;
}

export function tan(x: number): number {
  if (x === 0) return x;
  if (!Number.isFinite(x)) return Number.NaN;
  const { octant, rest: z } = reduceAngle(abs(x));
  const zz = z * z;
  let value = z;
  if (zz > 1e-14) {
    const p = polynomial(zz, [-13093.693918138379, 1153516.6483858742, -17956525.197648488]);
    const q = polynomial(
      zz,
      [1, 13681.296347069296, -1320892.3444021097, 25008380.18233579, -53869575.592945464],
    );
    value = z + z * ((zz * p) / q);
  }
  if (octant % 4 === 2) value = -1 / value;
  return x < 0 ? -value : value;
}

/** Arctangent on [0, 0.66]. */
function atanSeries(x: number): number {
  const z = x * x;
  const p = polynomial(
    z,
    [-0.8750608600031904, -16.157537187333652, -75.00855792314705, -122.88666844901361, -64.85021904942025],
  );
  const q = polynomial(
    z,
    [1, 24.858464901423062, 165.02700983169885, 432.88106049129027, 485.3903996359137, 194.5506571482614],
  );
  return x * ((z * p) / q) + x;
}

const MORE_BITS = 6.123233995736766e-17;

function atanPositive(x: number): number {
  if (x <= 0.66) return atanSeries(x);
  if (x > 2.414213562373095) return PI / 2 - atanSeries(1 / x) + MORE_BITS;
  return PI / 4 + atanSeries((x - 1) / (x + 1)) + 0.5 * MORE_BITS;
}

export const atan = (x: number): number => (x === 0 ? x : x > 0 ? atanPositive(x) : -atanPositive(-x));

export function asin(x: number): number {
  if (x === 0) return x;
  const magnitude = abs(x);
  if (magnitude > 1) return Number.NaN;
  const cosine = sqrt(1 - x * x);
  const value =
    magnitude > 0.7 ? PI / 2 - atanPositive(cosine / magnitude) : atanPositive(magnitude / cosine);
  return x < 0 ? -value : value;
}

export const acos = (x: number): number => PI / 2 - asin(x);

export function atan2(y: number, x: number): number {
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
  if (y === 0) return copySign(x < 0 || Object.is(x, -0) ? PI : 0, y);
  if (x === 0) return copySign(PI / 2, y);
  const isInfinite = abs(y) === Number.POSITIVE_INFINITY;
  if (x === Number.POSITIVE_INFINITY) return copySign(isInfinite ? PI / 4 : 0, y);
  if (x === Number.NEGATIVE_INFINITY) return copySign(isInfinite ? (3 * PI) / 4 : PI, y);
  if (isInfinite) return copySign(PI / 2, y);
  const angle = atan(y / x);
  if (x >= 0) return angle;
  return angle <= 0 ? angle + PI : angle - PI;
}

export function sinh(x: number): number {
  if (x === 0) return x;
  const z = abs(x);
  let value: number;
  if (z > 21) {
    value = exp(z) * 0.5;
  } else if (z > 0.5) {
    const e = exp(z);
    value = (e - 1 / e) * 0.5;
  } else {
    const zz = z * z;
    const p = polynomial(
      zz,
      [-26.30563213397497, -2894.211355989564, -89912.72022039509, -630767.3640497717],
    );
    const q = polynomial(zz, [1, -173.6789535582337, 15215.17378790019, -630767.3640497717]);
    value = (p * z) / q;
  }
  return x < 0 ? -value : value;
}

export function cosh(x: number): number {
  const z = abs(x);
  if (z > 21) return exp(z) * 0.5;
  const e = exp(z);
  return (e + 1 / e) * 0.5;
}

export function tanh(x: number): number {
  const z = abs(x);
  if (z > 44.014845965556525) return x < 0 ? -1 : 1;
  if (z >= 0.625) {
    const value = 1 - 2 / (exp(2 * z) + 1);
    return x < 0 ? -value : value;
  }
  if (x === 0) return x;
  const s = x * x;
  const p = polynomial(s, [-0.9643991794250523, -99.28772310019185, -1614.6876844170845]);
  const q = polynomial(s, [1, 112.81167849163293, 2235.4883906010045, 4844.063053251255]);
  return x + (x * s * p) / q;
}

export function hypot(x: number, y: number): number {
  const large = Math.max(abs(x), abs(y));
  if (abs(x) === Number.POSITIVE_INFINITY || abs(y) === Number.POSITIVE_INFINITY)
    return Number.POSITIVE_INFINITY;
  if (large === 0 || Number.isNaN(large)) return large;
  const ratio = Math.min(abs(x), abs(y)) / large;
  return large * sqrt(1 + ratio * ratio);
}

export function nextAfter(x: number, y: number): number {
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.NaN;
  if (x === y) return x;
  if (x === 0) return copySign(Number.MIN_VALUE, y);
  return fromBits(toBits(x) + (y > x === x > 0 ? 1n : -1n));
}

/** The cube root; `Math.cbrt` differs in the last digit for some arguments. */
export function cbrt(x: number): number {
  if (x === 0 || !Number.isFinite(x)) return x;
  const magnitude = abs(x);
  // Dividing the bits by three divides the exponent by three.
  let t =
    magnitude < 2.2250738585072014e-308
      ? fromBits(toBits(magnitude * 2 ** 54) / 3n + (696219795n << 32n))
      : fromBits(toBits(magnitude) / 3n + (715094163n << 32n));
  let r = (t * t) / magnitude;
  let s = 0.5428571428571428 + r * t;
  t *= 0.35714285714285715 + 1.6071428571428572 / (s + 1.4142857142857144 + -0.7053061224489796 / s);
  // Rounds up to 23 bits, so that `t * t` is exact.
  t = fromBits((toBits(t) & 0xffffffffc0000000n) + (1n << 30n));
  s = t * t;
  r = magnitude / s;
  r = (r - t) / (t + t + r);
  return copySign(t + t * r, x);
}

/** The IEEE 754 remainder: `x - n * y` with `n` the integer nearest to `x / y`. */
export function remainder(x: number, y: number): number {
  if (Number.isNaN(x) || Number.isNaN(y) || !Number.isFinite(x) || y === 0) return Number.NaN;
  if (!Number.isFinite(y) || x === 0) return x;
  const divisor = abs(y);
  let rest = abs(x);
  if (rest === divisor) return x < 0 ? -0 : 0;
  if (divisor <= Number.MAX_VALUE / 2) rest %= divisor + divisor;
  if (divisor < 4.450147717014403e-308) {
    if (rest + rest > divisor) {
      rest -= divisor;
      if (rest + rest >= divisor) rest -= divisor;
    }
  } else if (rest > 0.5 * divisor) {
    rest -= divisor;
    if (rest >= 0.5 * divisor) rest -= divisor;
  }
  return x < 0 ? -rest : rest;
}

/** `x * y + z`, rounded once. */
export function fma(x: number, y: number, z: number): number {
  if (x === 0 || y === 0 || !Number.isFinite(x) || !Number.isFinite(y)) return x * y + z;
  if (z === 0) return x * y;
  if (!Number.isFinite(z)) return z;
  const [xm, xe] = integerParts(x);
  const [ym, ye] = integerParts(y);
  const [zm, ze] = integerParts(z);
  const exponent = Math.min(xe + ye, ze);
  const sum = ((xm * ym) << BigInt(xe + ye - exponent)) + (zm << BigInt(ze - exponent));
  return scaleBigInt(sum, exponent);
}

/** `x` as `mantissa * 2 ** exponent` with an integer mantissa. */
function integerParts(x: number): [mantissa: bigint, exponent: number] {
  const [fraction, exponent] = frexp(x);
  return [BigInt(fraction * 2 ** 53), exponent - 53];
}

/** `mantissa * 2 ** exponent`, rounded once to the nearest even. */
function scaleBigInt(mantissa: bigint, exponent: number): number {
  if (mantissa === 0n) return 0;
  const magnitude = mantissa < 0n ? -mantissa : mantissa;
  const length = magnitude.toString(2).length;
  // Bits below the last one a double can hold, which is higher up for very small results.
  const extra = Math.max(length - 53, -1074 - exponent);
  let kept = magnitude;
  if (extra > 0) {
    const shift = BigInt(extra);
    const half = 1n << (shift - 1n);
    kept = magnitude >> shift;
    const rest = magnitude - (kept << shift);
    if (rest > half || (rest === half && (kept & 1n) === 1n)) kept++;
  }
  const value = ldexp(Number(kept), exponent + Math.max(extra, 0));
  return mantissa < 0n ? -value : value;
}
