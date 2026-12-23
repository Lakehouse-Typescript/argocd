/** Settings from environment variables. A value that is not valid or out of range counts as not set. */
import { durationToString, parseDuration } from '../gotemplate/time.ts';

/** The environment that settings are read from. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** A whole number between `min` and `max`. */
export function numberFromEnv(
  env: Environment,
  name: string,
  fallback: number,
  min = 0,
  max = 2_147_483_647,
): number {
  const text = env[name] ?? '';
  if (!/^[+-]?[0-9]+$/.test(text)) return fallback;
  const value = Number(text);
  return value < min || value > max ? fallback : value;
}

/** A Go duration such as `1m30s`, or a number of days such as `7d`, in milliseconds. */
export function durationFromEnv(env: Environment, name: string, fallbackMs: number, minMs = 0): number {
  const text = env[name] ?? '';
  if (text === '') return fallbackMs;
  const days = /^([0-9]+)d$/.exec(text)?.[1];
  const value = days === undefined ? goDuration(text) : Number(days) * 86_400_000;
  return value === undefined || value < minMs ? fallbackMs : value;
}

function goDuration(text: string): number | undefined {
  try {
    return Number(parseDuration(text)) / 1e6;
  } catch {
    return undefined;
  }
}

/** `true` or `false` in any case. */
export function booleanFromEnv(env: Environment, name: string, fallback: boolean): boolean {
  const text = (env[name] ?? '').toLowerCase();
  if (text === 'true') return true;
  return text === 'false' ? false : fallback;
}

/** Formats milliseconds like a Go duration, as the original does in its error texts. */
export const formatDuration = (milliseconds: number): string =>
  durationToString(BigInt(Math.round(milliseconds * 1e6)));
