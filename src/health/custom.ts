/** Health checks written in Lua: those that come with Argo CD and those from the settings. */
import type { ResourceOverrides } from '../diff/ignore.ts';
import { getResourceHealth } from '../lua/index.ts';
import type { HealthOverride } from './index.ts';

const checks = new WeakMap<ResourceOverrides, HealthOverride>();

/** The checks for kinds without a built-in one, and those that replace a built-in one. */
export function customHealthChecks(overrides: ResourceOverrides): HealthOverride {
  const known = checks.get(overrides);
  if (known) return known;
  const scripts = Object.fromEntries(
    [...overrides].map(([key, { HealthLua, UseOpenLibs }]) => [
      key,
      { healthLua: HealthLua, useOpenLibs: UseOpenLibs },
    ]),
  );
  const check: HealthOverride = (object) => getResourceHealth(object, scripts) ?? undefined;
  checks.set(overrides, check);
  return check;
}
