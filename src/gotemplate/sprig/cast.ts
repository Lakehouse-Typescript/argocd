/** Lenient conversions to numbers: `github.com/spf13/cast`, where anything unusable becomes 0. */

import { parseFloat64, parseInt64 } from '../strconv.ts';
import { floatToInt64, GoInt, type Value } from '../values.ts';

/** Integer types `cast` knows; other named types, such as `time.Duration`, become 0. */
function knownInteger(value: Value): bigint | undefined {
  return value instanceof GoInt && value.type !== 'time.Duration' ? value.value : undefined;
}

/** `cast.ToInt64`. */
export function toInt64(value: Value): bigint {
  const integer = knownInteger(value);
  if (integer !== undefined) return BigInt.asIntN(64, integer);
  if (typeof value === 'number') return floatToInt64(value);
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value !== 'string') return 0n;
  const parsed = parseInt64(value.replace(/\.0+$/, ''), 0);
  return parsed.error === undefined ? parsed.value : 0n;
}

/** `cast.ToInt`; the same on a 64-bit machine. */
export const toInt = toInt64;

/** `cast.ToFloat64`. */
export function toFloat64(value: Value): number {
  const integer = knownInteger(value);
  if (integer !== undefined) return Number(integer);
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'string') return 0;
  const parsed = parseFloat64(value);
  return parsed.error === undefined ? parsed.value : 0;
}
