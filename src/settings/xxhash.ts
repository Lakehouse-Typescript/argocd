/** XXH64, a fast hash that is not meant to keep secrets. */

const MASK = (1n << 64n) - 1n;
const PRIME_1 = 0x9e3779b185ebca87n;
const PRIME_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME_3 = 0x165667b19e3779f9n;
const PRIME_4 = 0x85ebca77c2b2ae63n;
const PRIME_5 = 0x27d4eb2f165667c5n;

const multiply = (a: bigint, b: bigint): bigint => (a * b) & MASK;
const rotate = (value: bigint, bits: bigint): bigint => ((value << bits) | (value >> (64n - bits))) & MASK;
const round = (lane: bigint, input: bigint): bigint =>
  multiply(rotate((lane + input * PRIME_2) & MASK, 31n), PRIME_1);
const merge = (hash: bigint, lane: bigint): bigint =>
  (multiply(hash ^ round(0n, lane), PRIME_1) + PRIME_4) & MASK;

/** The hash of some bytes with the seed 0. */
export function xxhash64(data: Uint8Array): bigint {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const long = (at: number): bigint => view.getBigUint64(at, true);
  let at = 0;
  let hash = PRIME_5;
  if (data.length >= 32) {
    let [a, b, c, d] = [(PRIME_1 + PRIME_2) & MASK, PRIME_2, 0n, MASK + 1n - PRIME_1];
    for (; at + 32 <= data.length; at += 32) {
      a = round(a, long(at));
      b = round(b, long(at + 8));
      c = round(c, long(at + 16));
      d = round(d, long(at + 24));
    }
    hash = (rotate(a, 1n) + rotate(b, 7n) + rotate(c, 12n) + rotate(d, 18n)) & MASK;
    for (const lane of [a, b, c, d]) hash = merge(hash, lane);
  }
  hash = (hash + BigInt(data.length)) & MASK;
  for (; at + 8 <= data.length; at += 8)
    hash = (multiply(rotate(hash ^ round(0n, long(at)), 27n), PRIME_1) + PRIME_4) & MASK;
  if (at + 4 <= data.length) {
    hash ^= multiply(BigInt(view.getUint32(at, true)), PRIME_1);
    hash = (multiply(rotate(hash, 23n), PRIME_2) + PRIME_3) & MASK;
    at += 4;
  }
  for (; at < data.length; at++)
    hash = multiply(rotate(hash ^ multiply(BigInt(view.getUint8(at)), PRIME_5), 11n), PRIME_1);
  hash = multiply(hash ^ (hash >> 33n), PRIME_2);
  hash = multiply(hash ^ (hash >> 29n), PRIME_3);
  return hash ^ (hash >> 32n);
}
