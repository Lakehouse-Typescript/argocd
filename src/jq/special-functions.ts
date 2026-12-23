/**
 * Gamma, error and Bessel functions with the algorithms of Go's `math` package (BSD license, Copyright The Go
 * Authors), which took them from the Cephes library and from FreeBSD's msun.
 */
import { cos, exp, log, polynomial, pow, sin } from './math.ts';

const { abs, floor, PI, sqrt } = Math;

const isNegativeInteger = (x: number): boolean => x < 0 && Number.isInteger(x);

const STIRLING = [
  0.0007873113957930937, -0.00022954996161337813, -0.0026813261780578124, 0.0034722222160545866,
  0.08333333333334822,
];
const GAMMA_P = [
  0.00016011952247675185, 0.0011913514700658638, 0.010421379756176158, 0.04763678004571372,
  0.20744822764843598, 0.4942148268014971, 1,
];
const GAMMA_Q = [
  -2.3158187332412014e-5, 0.0005396055804933034, -0.004456419138517973, 0.011813978522206043,
  0.035823639860549865, -0.23459179571824335, 0.0714304917030273, 1,
];

/** Stirling's formula as two factors, whose product may overflow. */
function stirling(x: number): [number, number] {
  if (x > 200) return [Number.POSITIVE_INFINITY, 1];
  const w = 1 / x;
  const correction = 2.5066282746310007 * (1 + w * polynomial(w, STIRLING));
  if (x > 143.01608) {
    const v = pow(x, 0.5 * x - 0.25);
    return [v, correction * (v / exp(x))];
  }
  return [pow(x, x - 0.5) / exp(x), correction];
}

export function gamma(value: number): number {
  let x = value;
  if (isNegativeInteger(x) || x === Number.NEGATIVE_INFINITY || Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return x;
  if (x === 0) return 1 / x;
  const magnitude = abs(x);
  if (magnitude > 33) {
    const [first, second] = stirling(magnitude);
    if (x >= 0) return first * second;
    const whole = floor(magnitude);
    const sign = whole % 2 === 0 ? -1 : 1;
    let z = magnitude - whole;
    if (z > 0.5) z = magnitude - (whole + 1);
    z = abs(magnitude * sin(PI * z));
    if (z === 0) return sign * Number.POSITIVE_INFINITY;
    const d = z * first * second;
    return sign * (Number.isFinite(d) ? PI / d : PI / z / first / second);
  }
  const nearZero = (z: number): number => z / ((1 + 0.5772156649015329 * x) * x);
  let z = 1;
  while (x >= 3) {
    x -= 1;
    z *= x;
  }
  while (x < 0) {
    if (x > -1e-9) return nearZero(z);
    z /= x;
    x += 1;
  }
  while (x < 2) {
    if (x < 1e-9) return x === 0 ? Number.POSITIVE_INFINITY : nearZero(z);
    z /= x;
    x += 1;
  }
  if (x === 2) return z;
  x -= 2;
  return (z * polynomial(x, GAMMA_P)) / polynomial(x, GAMMA_Q);
}

const LGAMMA_A_EVEN = [
  2.5214456545125733e-5, 0.00022086279071390839, 0.0011927076318336207, 0.007385550860814029,
  0.06735230105312927, 0.07721566490153287,
];
const LGAMMA_A_ODD = [
  4.4864094961891516e-5, 0.00010801156724758394, 0.0005100697921535113, 0.0028905138367341563,
  0.020580808432516733, 0.3224670334241136,
];
const LGAMMA_R = [
  7.326684307446256e-6, 0.0007779424963818936, 0.01864591917156529, 0.17193386563280308, 0.7219355475671381,
  1.3920053346762105, 1,
];
const LGAMMA_S = [
  3.194753265841009e-5, 0.0018402845140733772, 0.02664227030336386, 0.14635047265246445, 0.325778796408931,
  0.21498241596060885, -0.07721566490153287,
];
const LGAMMA_T1 = [
  0.00031563207090362595, -0.0014034646998923284, 0.006100538702462913, -0.032788541075985965,
  0.48383612272381005,
];
const LGAMMA_T2 = [
  -0.00031275416837512086, 0.000881081882437654, -0.0036845201678113826, 0.01797067508118204,
  -0.1475877229945939,
];
const LGAMMA_T3 = [
  0.0003355291926355191, -0.0005385953053567405, 0.0022596478090061247, -0.010314224129834144,
  0.06462494023913339,
];
const LGAMMA_U = [
  0.013381091853678766, 0.22896372806469245, 0.9777175279633727, 1.4549225013723477, 0.6328270640250934,
  -0.07721566490153287,
];
const LGAMMA_V = [
  0.003217092422824239, 0.10422264559336913, 0.7692851504566728, 2.128489763798934, 2.4559779371304113, 1,
];
const LGAMMA_W = [
  -0.0016309293409657527, 0.0008363399189962821, -0.00059518755745034, 0.0007936505586430196,
  -0.0027777777772877554, 0.08333333333333297,
];

/** `-sin(PI * x)` for a positive `x`. */
function negatedSinPi(value: number): number {
  let x = value;
  if (x < 0.25) return -sin(PI * x);
  let part: number;
  if (floor(x) !== x) {
    x %= 2;
    part = floor(x * 4);
  } else {
    x %= 2;
    part = x * 4;
  }
  if (part === 0) return -sin(PI * x);
  if (part <= 2) return -cos(PI * (0.5 - x));
  if (part <= 4) return -sin(PI * (1 - x));
  if (part <= 6) return cos(PI * (x - 1.5));
  return -sin(PI * (x - 2));
}

const LGAMMA_MINIMUM = 1.4616321449683622;

function lgammaBelow2(x: number): number {
  let y: number;
  let part: number;
  let result = 0;
  let offset = 1;
  if (x <= 0.9) {
    result = -log(x);
    offset = 0;
  }
  if (x >= LGAMMA_MINIMUM - 1 + offset + 0.27) {
    y = 1 + offset - x;
    part = 0;
  } else if (x >= LGAMMA_MINIMUM - 1 + offset - 0.27) {
    y = x - (LGAMMA_MINIMUM - 1 + offset);
    part = 1;
  } else {
    y = x - offset;
    part = 2;
  }
  const z = y * y;
  if (part === 0) {
    const p = y * polynomial(z, LGAMMA_A_EVEN) + z * polynomial(z, LGAMMA_A_ODD);
    return result + (p - 0.5 * y);
  }
  if (part === 1) {
    const w = z * y;
    const rest = polynomial(w, LGAMMA_T2) + y * polynomial(w, LGAMMA_T3);
    const p = z * polynomial(w, LGAMMA_T1) - (-3.638676997039505e-18 - w * rest);
    return result + (-0.12148629053584961 + p);
  }
  return result + (-0.5 * y + (y * polynomial(y, LGAMMA_U)) / polynomial(y, LGAMMA_V));
}

function lgammaPositive(x: number): number {
  if (x === 1 || x === 2) return 0;
  if (x < 2) return lgammaBelow2(x);
  if (x < 8) {
    const whole = floor(x);
    const y = x - whole;
    const result = 0.5 * y + (y * polynomial(y, LGAMMA_S)) / polynomial(y, LGAMMA_R);
    if (whole < 3) return result;
    let z = 1;
    for (let i = whole - 1; i >= 2; i--) z *= y + i;
    return result + log(z);
  }
  if (x < 2 ** 58) {
    const z = 1 / x;
    const y = z * z;
    const w = 0.4189385332046727 + z * (0.08333333333333297 + y * polynomial(y, LGAMMA_W.slice(0, -1)));
    return (x - 0.5) * (log(x) - 1) + w;
  }
  return x * (log(x) - 1);
}

/** The logarithm of the absolute value of the gamma function. */
export function lgamma(x: number): number {
  if (!Number.isFinite(x)) return x;
  if (x === 0) return Number.POSITIVE_INFINITY;
  const magnitude = abs(x);
  if (magnitude < 2 ** -70) return -log(magnitude);
  if (x > 0) return lgammaPositive(x);
  if (magnitude >= 2 ** 52) return Number.POSITIVE_INFINITY;
  const t = negatedSinPi(magnitude);
  if (t === 0) return Number.POSITIVE_INFINITY;
  // Go returns 0 at once for -1 and -2, but those are integers and handled by `t === 0`.
  return log(PI / abs(t * magnitude)) - lgammaPositive(magnitude);
}

const ERX = 0.8450629115104675;
const ERF_PP = [
  -2.3763016656650163e-5, -0.005770270296489442, -0.02848174957559851, -0.3250421072470015,
  0.12837916709551256,
];
const ERF_QQ = [
  -3.960228278775368e-6, 0.00013249473800432164, 0.005081306281875766, 0.0650222499887673,
  0.39791722395915535, 1,
];
const ERF_PA = [
  -0.002166375594868791, 0.035478304325618236, -0.11089469428239668, 0.31834661990116175, -0.3722078760357013,
  0.41485611868374833, -0.0023621185607526594,
];
const ERF_QA = [
  0.011984499846799107, 0.01363708391202905, 0.12617121980876164, 0.07182865441419627, 0.540397917702171,
  0.10642088040084423, 1,
];
const ERF_RA = [
  -9.814329344169145, -81.2874355063066, -184.60509290671104, -162.39666946257347, -62.375332450326006,
  -10.558626225323291, -0.6938585727071818, -0.009864944034847148,
];
const ERF_SA = [
  -0.0604244152148581, 6.570249770319282, 108.63500554177944, 429.00814002756783, 645.3872717332679,
  434.56587747522923, 137.65775414351904, 19.651271667439257, 1,
];
const ERF_RB = [
  -483.5191916086514, -1025.0951316110772, -637.5664433683896, -160.63638485582192, -17.757954917754752,
  -0.799283237680523, -0.0098649429247001,
];
const ERF_SB = [
  -22.44095244658582, 474.52854120695537, 2553.0504064331644, 3199.8582195085955, 1536.729586084437,
  325.7925129965739, 30.33806074348246, 1,
];

const highWord = new DataView(new ArrayBuffer(8));

/** `x * erfc(x)` for `x` from 1.25 to 28. */
function erfcTail(x: number): number {
  const s = 1 / (x * x);
  const near = x < 1 / 0.35;
  const quotient = polynomial(s, near ? ERF_RA : ERF_RB) / polynomial(s, near ? ERF_SA : ERF_SB);
  highWord.setFloat64(0, x);
  highWord.setUint32(4, 0);
  const z = highWord.getFloat64(0);
  return exp(-z * z - 0.5625) * exp((z - x) * (z + x) + quotient);
}

export function erf(x: number): number {
  if (Number.isNaN(x) || x === 0) return x;
  const magnitude = abs(x);
  let result: number;
  if (magnitude < 0.84375) {
    if (magnitude < 2.848094538889218e-306) {
      result = 0.125 * (8 * magnitude + 1.0270333367641007 * magnitude);
    } else if (magnitude < 2 ** -28) {
      result = magnitude + 0.1283791670955126 * magnitude;
    } else {
      const z = magnitude * magnitude;
      result = magnitude + magnitude * (polynomial(z, ERF_PP) / polynomial(z, ERF_QQ));
    }
  } else if (magnitude < 1.25) {
    result = ERX + polynomial(magnitude - 1, ERF_PA) / polynomial(magnitude - 1, ERF_QA);
  } else if (magnitude >= 6) {
    result = 1;
  } else {
    result = 1 - erfcTail(magnitude) / magnitude;
  }
  return x < 0 ? -result : result;
}

export function erfc(x: number): number {
  if (Number.isNaN(x)) return x;
  const magnitude = abs(x);
  if (magnitude < 0.84375) {
    let result = magnitude;
    if (magnitude >= 2 ** -56) {
      const z = magnitude * magnitude;
      const y = polynomial(z, ERF_PP) / polynomial(z, ERF_QQ);
      result = magnitude < 0.25 ? magnitude + magnitude * y : 0.5 + (magnitude * y + (magnitude - 0.5));
    }
    return x < 0 ? 1 + result : 1 - result;
  }
  if (magnitude < 1.25) {
    const quotient = polynomial(magnitude - 1, ERF_PA) / polynomial(magnitude - 1, ERF_QA);
    return x < 0 ? 1 + ERX + quotient : 1 - ERX - quotient;
  }
  if (magnitude >= 28 || (x < 0 && magnitude > 6)) return x < 0 ? 2 : 0;
  const tail = erfcTail(magnitude) / magnitude;
  return x < 0 ? 2 - tail : tail;
}

/** Coefficients of an asymptotic expansion, for arguments from 8, 4.5454, 2.8571 and 2 upwards. */
type Expansion = readonly (readonly [p: readonly number[], q: readonly number[]])[];

function expansion(x: number, table: Expansion): number {
  const [p, q] = table[x >= 8 ? 0 : x >= 4.5454 ? 1 : x >= 2.8571 ? 2 : 3]!;
  const z = 1 / (x * x);
  return polynomial(z, p) / polynomial(z, q);
}

const P_ZERO: Expansion = [
  [
    [
      -5253.043804907295, -2485.216410094288, -257.06310567970485, -8.081670412753498, -0.07031249999999004,
      0,
    ],
    [47627.728414673096, 116752.97256437592, 40597.857264847255, 3833.7447536412183, 116.53436461966818, 1],
  ],
  [
    [
      -346.4333883656049, -331.23129964917297, -67.67476522651673, -4.159610644705878, -0.07031249408735993,
      -1.141254646918945e-11,
    ],
    [2406.058159229391, 9625.445143577745, 5978.970943338558, 1051.2523059570458, 60.753938269230034, 1],
  ],
  [
    [
      -31.44794705948885, -58.07917047017376, -21.96597747348831, -2.409032215495296, -0.07031196163814817,
      -2.547046017719519e-9,
    ],
    [173.58093081333575, 1127.9967985690741, 1193.6078379211153, 361.51398305030386, 35.85603380552097, 1],
  ],
  [
    [
      -3.2336457935133534, -11.193166886035675, -7.635696138235278, -1.4507384678095299, -0.07030309954836247,
      -8.875343330325264e-8,
    ],
    [14.65761769482562, 153.87539420832033, 270.4702786580835, 136.2067942182152, 22.22029975320888, 1],
  ],
];
const Q_ZERO: Expansion = [
  [
    [37014.62677768878, 8859.197207564686, 557.6733802564019, 11.76820646822527, 0.0732421874999935, 0],
    [
      -343899.2935378666, 840501.5798190605, 803309.2571195144, 142538.29141912048, 8098.344946564498,
      163.77602689568982, 1,
    ],
  ],
  [
    [
      1989.9778586460538, 1027.243765961641, 135.11157728644983, 5.8356350896205695, 0.07324217666126848,
      1.8408596359451553e-11,
    ],
    [
      -5354.342756019448, 35976.75384251145, 56751.11228949473, 18847.28877857181, 2077.81416421393,
      82.77661022365378, 1,
    ],
  ],
  [
    [
      166.73394869665117, 170.8080913405656, 42.621844074541265, 3.344231375161707, 0.07324111800429114,
      4.377410140897386e-9,
    ],
    [
      -149.2474518361564, 2516.3336892036896, 6460.425167525689, 3704.1482262011136, 709.689221056606,
      48.75887297245872, 1,
    ],
  ],
  [
    [
      16.252707571092927, 31.666231750478154, 14.495602934788574, 1.99819174093816, 0.07322342659630793,
      1.5044444488698327e-7,
    ],
    [
      -5.3109549388266695, 212.66638851179883, 882.9358451124886, 844.7837575953201, 269.34811860804984,
      30.36558483552192, 1,
    ],
  ],
];
const P_ONE: Expansion = [
  [
    [7914.479540318917, 3874.7453891396053, 412.05185430737856, 13.239480659307358, 0.11718749999998865, 0],
    [30804.27206278888, 97602.79359349508, 36956.206026903346, 3650.9308342085346, 114.20737037567841, 1],
  ],
  [
    [
      528.7152013633375, 517.6361395331998, 108.30818299018911, 6.802751278684329, 0.1171874931906141,
      1.3199051955624352e-11,
    ],
    [1504.0468881036106, 7844.690317495512, 5353.26695291488, 991.4014187336144, 59.28059872211313, 1],
  ],
  [
    [
      48.55906851973649, 91.05501107507813, 35.11940355916369, 3.9329775003331564, 0.11718686556725359,
      3.025039161373736e-9,
    ],
    [103.78793243963928, 890.8113463982564, 1046.8713997577513, 336.76245874782575, 34.79130950012515, 1],
  ],
  [
    [
      5.073523125888185, 17.693971127168773, 12.242610914826123, 2.368514966676088, 0.11717621946268335,
      1.0771083010687374e-7,
    ],
    [8.364638933716183, 117.6793732871471, 232.2764690571628, 125.29022716840275, 21.43648593638214, 1],
  ],
];
const Q_ONE: Expansion = [
  [
    [-48438.512428575035, -11849.806670242959, -759.6017225139501, -16.271753454459, -0.10253906249999271, 0],
    [
      -294490.26430383464, 666601.2326177764, 719657.7236832409, 133875.33628724958, 7825.385999233485,
      161.3953697007229, 1,
    ],
  ],
  [
    [
      -2612.4444045321566, -1373.1937606550816, -183.66960747488838, -8.05644828123936, -0.10253905024137543,
      -2.089799311417641e-11,
    ],
    [
      -4719.183547951285, 27948.075163891812, 49851.42709103523, 17468.48519249089, 1991.7987346048596,
      81.27655013843358, 1,
    ],
  ],
  [
    [
      -219.21012847890933, -228.2445407376317, -57.847221656278364, -4.610115811394734, -0.10253782982083709,
      -5.078312264617666e-9,
    ],
    [
      -135.20119144430734, 1903.119193388108, 5547.729097207228, 3380.1528667952634, 673.8651126766997,
      47.66515503237295, 1,
    ],
  ],
  [
    [
      -21.371921170370406, -42.32531333728305, -19.663616264370372, -2.7522056827818746, -0.10251704260798555,
      -1.7838172751095887e-7,
    ],
    [
      -4.959498988226282, 155.94900333666612, 739.3932053204672, 757.5028348686454, 252.98154998219053,
      29.533362906052385, 1,
    ],
  ],
];
const pZero = (x: number): number => 1 + expansion(x, P_ZERO);
const qZero = (x: number): number => (-0.125 + expansion(x, Q_ZERO)) / x;
const pOne = (x: number): number => 1 + expansion(x, P_ONE);
const qOne = (x: number): number => (0.375 + expansion(x, Q_ONE)) / x;

const INVERSE_SQRT_PI = 0.5641895835477563;
const TWO_OVER_PI = 2 / PI;

/** Bessel functions for `x >= 2`: order 0 or 1, first or second kind. */
function besselLarge(x: number, order: 0 | 1, second: boolean): number {
  const s = sin(x);
  const c = cos(x);
  let ss = order === 0 ? s - c : -s - c;
  let cc = order === 0 ? s + c : s - c;
  if (x < Number.MAX_VALUE / 2) {
    // Computes the smaller of the two without cancellation.
    const z = order === 0 ? -cos(x + x) : cos(x + x);
    if (order === 0 ? s * c < 0 : s * c > 0) cc = z / ss;
    else ss = z / cc;
  }
  if (x > 2 ** 129) return (INVERSE_SQRT_PI * (second ? ss : cc)) / sqrt(x);
  const u = order === 0 ? pZero(x) : pOne(x);
  const v = order === 0 ? qZero(x) : qOne(x);
  return (INVERSE_SQRT_PI * (second ? u * ss + v * cc : u * cc - v * ss)) / sqrt(x);
}

export function j0(value: number): number {
  const x = abs(value);
  if (Number.isNaN(x)) return x;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x >= 2) return besselLarge(x, 0, false);
  if (x < 2 ** -27) return 1;
  if (x < 2 ** -13) return 1 - 0.25 * x * x;
  const z = x * x;
  const r =
    z *
    polynomial(
      z,
      [-4.618326885321032e-9, 1.8295404953270067e-6, -0.00018997929423885472, 0.015624999999999995],
    );
  const s = polynomial(
    z,
    [1.1661400333379e-9, 5.135465502073181e-7, 0.00011692678466333745, 0.015619102946489001, 1],
  );
  if (x < 1) return 1 + z * (-0.25 + r / s);
  const u = 0.5 * x;
  return (1 + u) * (1 - u) + z * (r / s);
}

export function y0(x: number): number {
  if (x < 0 || Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x === 0) return Number.NEGATIVE_INFINITY;
  if (x >= 2) return besselLarge(x, 0, true);
  if (x <= 2 ** -27) return -0.07380429510868723 + TWO_OVER_PI * log(x);
  const z = x * x;
  const u = polynomial(
    z,
    [
      -3.982051941321034e-11, 1.9559013703502292e-8, -3.8140705372436416e-6, 0.00034745343209368365,
      -0.01381856719455969, 0.17666645250918112, -0.07380429510868723,
    ],
  );
  const v = polynomial(
    z,
    [4.4111031133267547e-10, 2.591508518404578e-7, 7.600686273503533e-5, 0.01273048348341237, 1],
  );
  return u / v + TWO_OVER_PI * j0(x) * log(x);
}

export function j1(value: number): number {
  const x = abs(value);
  if (Number.isNaN(x)) return x;
  if (x === Number.POSITIVE_INFINITY || x === 0) return 0;
  let result: number;
  if (x >= 2) {
    result = besselLarge(x, 1, false);
  } else if (x < 2 ** -27) {
    // Go forgets the sign here.
    return 0.5 * x;
  } else {
    const z = x * x;
    const r =
      z * polynomial(z, [4.9672799960958445e-8, -1.599556310840356e-5, 0.001407056669551897, -0.0625]);
    const s = polynomial(
      z,
      [
        1.2354227442613791e-11, 5.0463625707621704e-9, 1.1771846404262368e-6, 0.00018594678558863092,
        0.019153759953836346, 1,
      ],
    );
    result = 0.5 * x + (r * x) / s;
  }
  return value < 0 ? -result : result;
}

export function y1(x: number): number {
  if (x < 0 || Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x === 0) return Number.NEGATIVE_INFINITY;
  if (x >= 2) return besselLarge(x, 1, true);
  if (x <= 2 ** -54) return -TWO_OVER_PI / x;
  const z = x * x;
  const u = polynomial(
    z,
    [
      -9.190991580398789e-8, 2.352526005616105e-5, -0.0019125689587576355, 0.05044387166398113,
      -0.19605709064623894,
    ],
  );
  const v = polynomial(
    z,
    [
      1.6655924620799208e-11, 6.227414523646215e-9, 1.3560880109751623e-6, 0.00020255258102513517,
      0.01991673182366499, 1,
    ],
  );
  return x * (u / v) + TWO_OVER_PI * (j1(x) * log(x) - 1 / x);
}

/** Highest order for which the recurrences below are followed; the loops take time proportional to it. */
export const MAX_ORDER = 1_000_000;

/** The Bessel function of the first kind of an integer order. */
export function jn(order: number, value: number): number {
  if (Number.isNaN(value)) return value;
  if (!Number.isFinite(value)) return 0;
  if (order === 0) return j0(value);
  if (value === 0) return 0;
  const n = abs(order);
  const signed = order < 0 ? -value : value;
  if (n === 1) return j1(signed);
  const x = abs(signed);
  const negative = signed < 0 && n % 2 === 1;
  let b: number;
  if (n <= x) {
    if (x >= 2 ** 302) {
      const s = sin(x);
      const c = cos(x);
      const part = [c + s, -c + s, -c - s, c - s][n % 4]!;
      b = (INVERSE_SQRT_PI * part) / sqrt(x);
    } else {
      if (n > MAX_ORDER) return Number.NaN;
      let a = j0(x);
      b = j1(x);
      for (let i = 1; i < n; i++) [a, b] = [b, b * ((i + i) / x) - a];
    }
  } else if (x < 2 ** -29) {
    b = 0;
    if (n <= 33) {
      const half = x * 0.5;
      b = half;
      let a = 1;
      for (let i = 2; i <= n; i++) {
        a *= i;
        b *= half;
      }
      b /= a;
    }
  } else {
    if (n > MAX_ORDER) return 0;
    b = jnBackward(n, x);
  }
  return negative ? -b : b;
}

/** Backward recurrence with a continued fraction, for `n > x`. */
function jnBackward(n: number, x: number): number {
  const w = (n + n) / x;
  const h = 2 / x;
  let q0 = w;
  let z = w + h;
  let q1 = w * z - 1;
  let k = 1;
  while (q1 < 1e9) {
    k++;
    z += h;
    [q0, q1] = [q1, z * q1 - q0];
  }
  let t = 0;
  for (let i = 2 * (n + k); i >= n + n; i -= 2) t = 1 / (i / x - t);
  let a = t;
  let b = 1;
  const mayOverflow = n * log(abs(h * n)) >= 709.782712893384;
  for (let i = n - 1; i > 0; i--) {
    [a, b] = [b, (b * (i + i)) / x - a];
    if (mayOverflow && b > 1e100) {
      a /= b;
      t /= b;
      b = 1;
    }
  }
  return (t * j0(x)) / b;
}

/** The Bessel function of the second kind of an integer order. */
export function yn(order: number, x: number): number {
  if (x < 0 || Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (order === 0) return y0(x);
  const n = abs(order);
  const negative = order < 0 && n % 2 === 1;
  if (x === 0) return negative ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  let b: number;
  if (n === 1) {
    b = y1(x);
  } else if (x >= 2 ** 302) {
    const s = sin(x);
    const c = cos(x);
    const part = [s - c, -s - c, -s + c, s + c][n % 4]!;
    b = (INVERSE_SQRT_PI * part) / sqrt(x);
  } else {
    let a = y0(x);
    b = y1(x);
    if (n > MAX_ORDER && x > MAX_ORDER) return Number.NaN;
    for (let i = 1; i < n && b !== Number.NEGATIVE_INFINITY; i++) [a, b] = [b, ((i + i) / x) * b - a];
  }
  return negative ? -b : b;
}
