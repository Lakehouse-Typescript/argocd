/** Random command lines. */
import type { Random } from '../../support/conformance.ts';

/** Values to try for a flag; `true` stands for the flag without a value. */
export type Pool = Readonly<Record<string, readonly (string | true)[]>>;

/** Up to `max` flags with values from the pool, sometimes one of them twice. */
export function randomFlags(random: Random, pool: Pool, max: number): string[] {
  const names = Object.keys(pool);
  return Array.from({ length: 1 + random.int(max) }, () => {
    const name = random.pick(names);
    const value = random.pick<string | true>(pool[name] ?? [true]);
    if (value === true) return [`--${name}`];
    return random.chance(0.5) ? [`--${name}`, value] : [`--${name}=${value}`];
  }).flat();
}
