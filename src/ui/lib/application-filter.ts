/** Search, filters and order of the list of applications. The address of the page holds all of it. */
import type { Application } from '../../api/types.ts';
import { compareStrings } from '../../json/index.ts';
import {
  clusterOf,
  HEALTH_STATUSES,
  healthOf,
  isAutoSynced,
  keyOf,
  type OperationSummary,
  operationOf,
  SYNC_STATUSES,
  sourcesOf,
  syncStatusOf,
} from './application.ts';
import { matchesPattern, parseRequirement } from './selector.ts';
import { parseTime } from './time.ts';

/** Properties that a filter compares. Each holds the values that are wanted; none means all. */
export const FACETS = [
  'sync',
  'health',
  'operation',
  'autoSync',
  'project',
  'cluster',
  'namespace',
  'repository',
  'revision',
  'label',
  'annotation',
] as const;
export type Facet = (typeof FACETS)[number];

export const SORT_KEYS = ['name', 'health', 'sync', 'project', 'synced', 'created'] as const;
export type SortKey = (typeof SORT_KEYS)[number];

/** Everything that decides which applications are shown, and in which order. */
export interface ApplicationQuery {
  readonly search: string;
  readonly onlyFavorites: boolean;
  readonly wanted: Readonly<Partial<Record<Facet, readonly string[]>>>;
  readonly sort: SortKey;
  readonly isDescending: boolean;
}

export const EMPTY_QUERY: ApplicationQuery = {
  search: '',
  onlyFavorites: false,
  wanted: {},
  sort: 'name',
  isDescending: false,
};

// The names in addresses are those of the original.
const PARAMETERS: Readonly<Record<Facet, string>> = {
  sync: 'sync',
  health: 'health',
  operation: 'operation',
  autoSync: 'autoSync',
  project: 'proj',
  cluster: 'cluster',
  namespace: 'namespace',
  repository: 'repo',
  revision: 'targetRevision',
  label: 'labels',
  annotation: 'annotations',
};

/** Reads the query of an address. Values are separated by commas; those of labels are escaped once more. */
export function parseQuery(search: URLSearchParams): ApplicationQuery {
  const wanted: Partial<Record<Facet, readonly string[]>> = {};
  for (const facet of FACETS) {
    const values = (search.get(PARAMETERS[facet]) ?? '')
      .split(',')
      .filter((value) => value !== '')
      .map(unescapeValue);
    if (values.length > 0) wanted[facet] = [...new Set(values)];
  }
  const sort = search.get('sort') ?? '';
  return {
    search: search.get('search') ?? '',
    onlyFavorites: search.get('showFavorites') === 'true',
    wanted,
    sort: SORT_KEYS.find((key) => key === sort) ?? 'name',
    isDescending: search.get('order') === 'desc',
  };
}

// A selector such as `a in (b, c)` contains commas itself.
const escapeValue = (value: string): string => value.replace(/[%,]/g, encodeURIComponent);
function unescapeValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Writes a query into the parameters of an address. Other parameters stay. */
export function writeQuery(query: ApplicationQuery, search = new URLSearchParams()): URLSearchParams {
  const result = new URLSearchParams(search);
  const set = (name: string, value: string): void => {
    if (value === '') result.delete(name);
    else result.set(name, value);
  };
  set('search', query.search);
  set('showFavorites', query.onlyFavorites ? 'true' : '');
  for (const facet of FACETS) set(PARAMETERS[facet], (query.wanted[facet] ?? []).map(escapeValue).join(','));
  set('sort', query.sort === 'name' ? '' : query.sort);
  set('order', query.isDescending ? 'desc' : '');
  return result;
}

/** A query with other wanted values for one property. */
export function withFacet(
  query: ApplicationQuery,
  facet: Facet,
  values: readonly string[],
): ApplicationQuery {
  const { [facet]: _, ...wanted } = query.wanted;
  return { ...query, wanted: values.length === 0 ? wanted : { ...wanted, [facet]: values } };
}

/** How many properties are filtered. */
export const countFilters = (query: ApplicationQuery): number =>
  Object.keys(query.wanted).length + (query.onlyFavorites ? 1 : 0);

/** The values of one application, worked out once: a list of thousands is filtered at every key stroke. */
interface Facts {
  readonly text: string;
  readonly values: Readonly<Record<Exclude<Facet, 'label' | 'annotation'>, readonly string[]>>;
  readonly syncedAt: number;
  readonly createdAt: number;
}

const known = new WeakMap<Application, Facts>();

function factsOf(application: Application): Facts {
  const found = known.get(application);
  if (found) return found;
  const { spec, metadata, status } = application;
  const sources = sourcesOf(spec);
  const labels = Object.entries(metadata.labels ?? {}).map(([key, value]) => `${key}=${value}`);
  const { server = '', name: cluster = '', namespace = '' } = spec.destination;
  const isMoving = (summary: OperationSummary): OperationSummary =>
    summary === 'Terminating' || summary === 'Deleting' ? 'Syncing' : summary;
  const facts: Facts = {
    text: [
      metadata.name,
      metadata.namespace,
      spec.project,
      cluster || server,
      namespace,
      ...sources.flatMap(({ repoURL, path, chart, targetRevision }) => [
        repoURL,
        path,
        chart,
        targetRevision,
      ]),
      ...labels,
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase(),
    values: {
      sync: [syncStatusOf(application)],
      health: [healthOf(application)],
      operation: [isMoving(operationOf(application))],
      autoSync: [isAutoSynced(spec) ? 'Enabled' : 'Disabled'],
      project: [spec.project],
      cluster: [...new Set([clusterOf(spec), server].filter((value) => value !== ''))],
      namespace: namespace === '' ? [] : [namespace],
      repository: [...new Set(sources.map(({ repoURL }) => repoURL))],
      revision: [...new Set(sources.map(({ targetRevision }) => targetRevision || 'HEAD'))],
    },
    syncedAt:
      parseTime(status?.operationState?.finishedAt) ?? parseTime(status?.operationState?.startedAt) ?? 0,
    createdAt: parseTime(metadata.creationTimestamp) ?? 0,
  };
  known.set(application, facts);
  return facts;
}

type Test = (application: Application) => boolean;

/** The original writes a cluster as `name (https://address)`. */
const clusterPatterns = (value: string): string[] => {
  const both = /^(.*) \((https?:.*)\)$/.exec(value);
  return both ? [both[1] ?? '', both[2] ?? ''] : [value];
};

function testOf(facet: Facet, wanted: readonly string[]): Test {
  if (facet === 'label' || facet === 'annotation') {
    const requirements = wanted.map(parseRequirement);
    return ({ metadata }) => {
      const pairs = (facet === 'label' ? metadata.labels : metadata.annotations) ?? {};
      return requirements.every((test) => test(pairs));
    };
  }
  const patterns = facet === 'cluster' ? wanted.flatMap(clusterPatterns) : wanted;
  const exact = new Set(patterns);
  const withStars = patterns.filter((pattern) => pattern.includes('*'));
  return (application) =>
    factsOf(application).values[facet].some(
      (value) => exact.has(value) || withStars.some((pattern) => matchesPattern(value, pattern)),
    );
}

const rankOf = (statuses: readonly string[], status: string): number => {
  const index = statuses.indexOf(status);
  return index === -1 ? statuses.length : index;
};

const COMPARATORS: Readonly<Record<SortKey, (a: Application, b: Application) => number>> = {
  name: () => 0,
  health: (a, b) => rankOf(HEALTH_STATUSES, healthOf(a)) - rankOf(HEALTH_STATUSES, healthOf(b)),
  sync: (a, b) => rankOf(SYNC_STATUSES, syncStatusOf(a)) - rankOf(SYNC_STATUSES, syncStatusOf(b)),
  project: (a, b) => compareStrings(a.spec.project, b.spec.project),
  // The latest comes first, as people look for what has just changed.
  synced: (a, b) => factsOf(b).syncedAt - factsOf(a).syncedAt,
  created: (a, b) => factsOf(b).createdAt - factsOf(a).createdAt,
};

const byName = (a: Application, b: Application): number =>
  compareStrings(a.metadata.name ?? '', b.metadata.name ?? '') ||
  compareStrings(a.metadata.namespace ?? '', b.metadata.namespace ?? '');

/** The result of {@link select}. */
export interface Selection {
  /** The applications to show, in order. */
  readonly applications: readonly Application[];
  /** How many applications there would be for each value of a property, given all other filters. */
  readonly counts: Readonly<Record<Facet, ReadonlyMap<string, number>>>;
}

/** Applies a query to all applications. */
export function select(
  applications: Iterable<Application>,
  query: ApplicationQuery,
  favorites: ReadonlySet<string> = new Set(),
): Selection {
  const words = query.search.toLowerCase().split(/\s+/).filter(Boolean);
  const tests = FACETS.flatMap((facet) => {
    const wanted = query.wanted[facet];
    return wanted ? [{ facet, fits: testOf(facet, wanted) }] : [];
  });
  const selected: Application[] = [];
  const counts = Object.fromEntries(FACETS.map((facet) => [facet, new Map<string, number>()])) as Record<
    Facet,
    Map<string, number>
  >;
  const count = (facet: Facet, application: Application): void => {
    const map = counts[facet];
    for (const value of shownValues(facet, application)) map.set(value, (map.get(value) ?? 0) + 1);
  };
  for (const application of applications) {
    const { text } = factsOf(application);
    if (!words.every((word) => text.includes(word))) continue;
    if (query.onlyFavorites && !favorites.has(keyOf(application))) continue;
    let failed: Facet | undefined;
    let failures = 0;
    for (const { facet, fits } of tests)
      if (!fits(application)) {
        failed = facet;
        if (++failures > 1) break;
      }
    // An application that only one filter excludes still counts for the values of that filter.
    if (failures === 1 && failed) count(failed, application);
    if (failures > 0) continue;
    selected.push(application);
    for (const facet of FACETS) count(facet, application);
  }
  const compare = COMPARATORS[query.sort];
  selected.sort((a, b) => compare(a, b) || byName(a, b));
  if (query.isDescending) selected.reverse();
  return { applications: selected, counts };
}

function shownValues(facet: Facet, application: Application): readonly string[] {
  if (facet === 'label')
    return Object.entries(application.metadata.labels ?? {}).map(([key, value]) => `${key}=${value}`);
  if (facet === 'annotation') return [];
  // The address of a cluster can be filtered too, but the choice only offers its name.
  if (facet === 'cluster') return factsOf(application).values.cluster.slice(0, 1);
  return factsOf(application).values[facet];
}
