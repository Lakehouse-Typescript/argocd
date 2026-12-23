/** The `math` library: a port of gopher-lua's `mathlib.go`. */

import { libraryTable, libraryTemplate } from './base-library.ts';
import { frexp, goPow, ldexp, luaModulo } from './number.ts';
import type { LuaState, LuaThread } from './thread.ts';
import type { Builtin } from './value.ts';

const unary =
  (compute: (value: number) => number): Builtin =>
  (L) => {
    L.push(compute(L.checkNumber(1)));
    return 1;
  };

const binary =
  (compute: (left: number, right: number) => number): Builtin =>
  (L) => {
    L.push(compute(L.checkNumber(1), L.checkNumber(2)));
    return 1;
  };

/** Picks one argument; `replaces` tells whether a value is better than the best one so far. */
const select =
  (replaces: (value: number, best: number) => boolean): Builtin =>
  (L) => {
    if (L.argCount === 0) {
      throw L.error('wrong number of arguments');
    }
    let best = L.checkNumber(1);
    const count = L.argCount;
    for (let i = 2; i <= count; i++) {
      const value = L.checkNumber(i);
      if (replaces(value, best)) {
        best = value;
      }
    }
    L.push(best);
    return 1;
  };

const LOG10_OF_2 = 0.3010299956639812;

/** Go computes the decimal logarithm from the binary one, which gives another last digit than JavaScript. */
function log10(value: number): number {
  const [fraction, exponent] = frexp(value);
  const binaryLogarithm = fraction === 0.5 ? exponent - 1 : Math.log(fraction) * Math.LOG2E + exponent;
  return binaryLogarithm * LOG10_OF_2;
}

function randomBelow(L: LuaThread, limit: number): number {
  if (limit <= 0) {
    throw L.panic('invalid argument to Intn');
  }
  return Math.floor(L.state.random() * limit);
}

/** A small seedable generator (mulberry32), so that a script gets the same sequence for the same seed. */
function seededRandom(seed: number): () => number {
  let state = (Math.trunc(seed / 0x1_0000_0000) ^ seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

const MATH_LIBRARY = libraryTemplate({
  abs: unary(Math.abs),
  acos: unary(Math.acos),
  asin: unary(Math.asin),
  atan: unary(Math.atan),
  atan2: binary(Math.atan2),
  ceil: unary(Math.ceil),
  cos: unary(Math.cos),
  cosh: unary(Math.cosh),
  deg: unary((value) => (value * 180) / Math.PI),
  exp: unary(Math.exp),
  floor: unary(Math.floor),
  fmod: binary((left, right) => left % right),
  frexp(L) {
    const [fraction, exponent] = frexp(L.checkNumber(1));
    L.push(fraction);
    L.push(exponent);
    return 2;
  },
  ldexp(L) {
    L.push(ldexp(L.checkNumber(1), L.checkInt(2)));
    return 1;
  },
  log: unary(Math.log),
  log10: unary(log10),
  max: select((value, best) => value > best),
  min: select((value, best) => value < best),
  mod: binary(luaModulo),
  modf(L) {
    const value = L.checkNumber(1);
    const whole = Math.trunc(value);
    L.push(whole);
    L.push(value - whole);
    return 2;
  },
  pow: binary(goPow),
  rad: unary((value) => (value * Math.PI) / 180),
  random(L) {
    if (L.argCount === 0) {
      L.push(L.state.random());
    } else if (L.argCount === 1) {
      L.push(randomBelow(L, L.checkInt(1)) + 1);
    } else {
      const min = L.checkInt(1);
      L.push(randomBelow(L, L.checkInt(2) + 1 - min) + min);
    }
    return 1;
  },
  randomseed(L) {
    L.state.random = seededRandom(L.checkInt(1));
    return 0;
  },
  sin: unary(Math.sin),
  sinh: unary(Math.sinh),
  sqrt: unary(Math.sqrt),
  tan: unary(Math.tan),
  tanh: unary(Math.tanh),
});

export function openMath(state: LuaState): void {
  const library = libraryTable(MATH_LIBRARY);
  library.setString('pi', Math.PI);
  library.setString('huge', Number.MAX_VALUE);
  state.globals.setString('math', library);
}
