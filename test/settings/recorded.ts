/**
 * Replays what the unit tests of the original do: every call of the listed Go functions with its arguments and
 * results, as recorded by running the Go tests with instrumented functions (see `test/fixtures/project/README.md`).
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { errorMessage } from '../../src/errors.ts';
import { isObject, parseJson, stringifyJson } from '../../src/json/index.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

/** One call of a Go function. */
export interface RecordedCall {
  /** `Type.Method` or `function`. */
  f: string;
  /** Unix time of the call in nanoseconds. */
  now: number | bigint;
  recv?: unknown;
  args: unknown[];
  /** The receiver after the call, if the call changed it. */
  after?: unknown;
  /** The arguments after the call, if the call changed one of them. */
  mutated?: unknown[];
  results: unknown[] | null;
}

/** Repeats a call with our function. `undefined` skips the call. */
export type Replay = (call: RecordedCall) => readonly [ours: unknown, theirs: unknown] | undefined;

/**
 * The recorded calls of a fixture. With `RECORDED_CALLS=<directory>` the fixture is written again from the file
 * `<directory>/<name with - for />.jsonl`, if there is one.
 */
export function recordedCalls(name: string): RecordedCall[] {
  const file = join(FIXTURES, `${name}.json.gz`);
  const recording =
    process.env.RECORDED_CALLS && join(process.env.RECORDED_CALLS, `${name.replace('/', '-')}.jsonl`);
  if (recording && existsSync(recording)) {
    const seen = new Set<string>();
    const calls = readFileSync(recording, 'utf8')
      .split('\n')
      .filter((line) => {
        const key = line.replace(/"now":\d+,/, '');
        return line !== '' && !seen.has(key) && seen.add(key);
      });
    writeFileSync(file, gzipSync(`[${calls.join(',\n')}]`, { level: 9 }));
  }
  return parseJson(gunzipSync(readFileSync(file)).toString('utf8')) as RecordedCall[];
}

/** The value without fields that Go would leave out: undefined ones, null and empty lists, objects and texts. */
export function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (!isObject(value)) return value ?? null;
  const entries = Object.entries(value)
    .map(([key, item]) => [key, compact(item)] as const)
    .filter(([, item]) => {
      if (item === null || item === '' || item === false || item === 0) return false;
      return typeof item !== 'object' || Object.keys(item).length > 0;
    });
  return Object.fromEntries(entries);
}

/** The recorded message of the last result, `''` for success. */
export function recordedError(call: RecordedCall): string {
  const error = call.results?.at(-1);
  return isObject(error) && typeof error.error === 'string' ? error.error : '';
}

/** Runs something and returns `[result, '']` or `[undefined, message]`. */
export function outcome<T>(work: () => T): [T | undefined, string] {
  try {
    return [work(), ''];
  } catch (error) {
    return [undefined, errorMessage(error)];
  }
}

/**
 * Checks every recorded call that has an entry in `replays`.
 * Functions without an entry must be named in `ignored`, so that none is forgotten.
 */
export function replayAll(
  name: string,
  replays: Readonly<
    Record<string, (call: RecordedCall) => readonly [ours: unknown, theirs: unknown] | undefined>
  >,
  ignored: readonly string[] = [],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of recordedCalls(name)) {
    const replay = Object.hasOwn(replays, call.f) ? replays[call.f] : undefined;
    if (replay === undefined) {
      assert.ok(ignored.includes(call.f), `${call.f} is neither replayed nor ignored`);
      continue;
    }
    const pair = replay(call);
    if (pair === undefined) continue;
    const [ours, theirs] = pair;
    assert.deepEqual(compact(ours), compact(theirs), `${call.f}: ${stringifyJson(call).slice(0, 4000)}`);
    counts.set(call.f, (counts.get(call.f) ?? 0) + 1);
  }
  return counts;
}
