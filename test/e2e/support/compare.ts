/** Compares what two implementations did with the same scenarios. */
import type { JsonObject } from '../../../src/json/index.ts';
import { getArray, getPath, getString, stringifyJson } from '../../../src/json/index.ts';
import { differences } from '../../support/differences.ts';
import { comparable, type Snapshot } from './scenario.ts';

/** What {@link ../run.ts} writes. */
export interface Recording {
  readonly results: Readonly<Record<string, Snapshot[] | string>>;
  readonly metrics: string;
}

/**
 * Scenarios with several possible courses. Here, two runs of the original differ in the same way: how often it repaired
 * the application before it was looked at, or whether it left a finalizer behind.
 */
const UNSTABLE = new Set(['auto-heal', 'hook-phases', 'delete-hooks', 'resource-actions']);

/** Depends on the moment at which the application was looked at. */
const isTiming = (path: string): boolean =>
  /\.hookPhase$|\.metadata\.generation$|\.metadata\.annotations(\.argocd\.argoproj\.io\/refresh)?$/.test(
    path,
  );

/** We keep an empty list where the original has none. */
const isEmptyList = (difference: string): boolean => /syncOptions: got \[\], want nothing$/.test(difference);

/** The original warns that it cannot delete what is gone already; for us, that is what was wanted. */
const isWarningAboutGone = (event: unknown): boolean =>
  /^Unable to delete application resources: .* not found$/.test(getString(event, 'message'));

/** A snapshot without what is allowed to differ. */
function prepared(snapshot: Snapshot): JsonObject {
  const plain = comparable(snapshot) as unknown as JsonObject;
  const events = getArray(plain, 'events').filter((event) => !isWarningAboutGone(event));
  // Tasks of a wave run at the same time, so their results come in any order. Nodes are sorted by names with random parts.
  for (const list of [
    getPath(plain, 'application', 'status', 'operationState', 'syncResult', 'resources'),
    getPath(plain, 'tree', 'nodes'),
  ])
    if (Array.isArray(list)) list.sort((a, b) => (stringifyJson(a) < stringifyJson(b) ? -1 : 1));
  return { ...plain, events };
}

/** What `actual` did differently from `expected`, by scenario. */
export function compareRecordings(actual: Recording, expected: Recording): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const [name, wanted] of Object.entries(expected.results)) {
    const result = actual.results[name];
    if (result === undefined || UNSTABLE.has(name)) continue;
    if (typeof result === 'string' || typeof wanted === 'string') {
      if (typeof result === 'string') found[name] = [result];
      continue;
    }
    const list = wanted.flatMap((snapshot, index) => {
      const own = result[index];
      if (own === undefined) return [`[${index}]: missing`];
      return differences(prepared(own), prepared(snapshot))
        .filter((difference) => !isTiming(difference.split(': ')[0] ?? '') && !isEmptyList(difference))
        .map((difference) => `[${index}] ${difference}`);
    });
    if (list.length > 0) found[name] = list;
  }
  return found;
}

/** Names of all metrics. */
export const metricNames = (metrics: string): Set<string> =>
  new Set([...metrics.matchAll(/^# TYPE (\S+)/gm)].map(([, name = '']) => name));
