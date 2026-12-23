/** Which resources Argo CD does not look at: `resource.exclusions`, `resource.inclusions` and `resource.selectors`. */
import { ArgoError, errorMessage } from '../errors.ts';
import { matchGlob } from '../glob/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { parseSelector } from '../kube/selector.ts';
import { decodeYaml, list, struct, text } from './go-decode.ts';
import type { Data } from './objects.ts';

/** Selects resources by group, kind and cluster. An empty or missing list selects everything. */
export interface FilteredResource {
  /** Glob patterns. */
  readonly apiGroups?: readonly string[];
  /** Names of kinds, or `*`. */
  readonly kinds?: readonly string[];
  /** Glob patterns for the URL of the cluster. */
  readonly clusters?: readonly string[];
  /** Label selector; only used in `resource.selectors`. */
  readonly selector?: string;
}

const FILTERED_RESOURCES = list(
  struct('settings.FilteredResource', {
    apiGroups: list(text),
    kinds: list(text),
    clusters: list(text),
    selector: text,
  }),
);

/** Kinds that change all the time and never belong to an application. */
const ALWAYS_EXCLUDED: readonly FilteredResource[] = [
  { apiGroups: ['events.k8s.io', 'metrics.k8s.io'] },
  { apiGroups: [''], kinds: ['Event'] },
  { apiGroups: ['coordination.k8s.io'], kinds: ['Lease'] },
];

const isAny = (patterns: readonly string[] = [], value: string): boolean =>
  patterns.length === 0 || patterns.some((pattern) => matchGlob(pattern, value));

const matches = (resource: FilteredResource, group: string, kind: string, server: string): boolean =>
  isAny(resource.apiGroups, group) &&
  (!resource.kinds?.length || resource.kinds.some((name) => name === '*' || name === kind)) &&
  isAny(resource.clusters, server);

/** Decides which resources are ignored altogether. */
export class ResourcesFilter {
  readonly #exclusions: readonly FilteredResource[];
  readonly #inclusions: readonly FilteredResource[];
  readonly #selectors: readonly FilteredResource[];

  constructor(
    exclusions: readonly FilteredResource[],
    inclusions: readonly FilteredResource[],
    selectors: readonly FilteredResource[],
  ) {
    this.#exclusions = [...ALWAYS_EXCLUDED, ...exclusions];
    this.#inclusions = inclusions;
    this.#selectors = selectors;
  }

  /** True when Argo CD ignores the kind in this cluster. */
  isExcludedResource(group: string, kind: string, server: string): boolean {
    if (this.#exclusions.some((resource) => matches(resource, group, kind, server))) return true;
    if (this.#inclusions.some((resource) => matches(resource, group, kind, server))) return false;
    // In a cluster that has inclusions, everything else is excluded.
    return this.#inclusions.some((resource) => isAny(resource.clusters, server));
  }

  /** The label selector that objects of the kind must match to be looked at; empty for all of them. */
  getLabelSelector(group: string, kind: string, server: string): string {
    return this.#selectors
      .filter((resource) => matches(resource, group, kind, server))
      .map(({ selector = '' }) => selector.trim())
      .filter((selector) => selector !== '')
      .join(',');
  }
}

/** Reads the three settings. Throws CONFIG_INVALID. */
export function parseResourcesFilter(data: Data): ResourcesFilter {
  const read = (key: string, what: string): FilteredResource[] => {
    try {
      return decodeYaml(data.get(key) ?? '', FILTERED_RESOURCES) ?? [];
    } catch (error) {
      throw new ArgoError('CONFIG_INVALID', `error unmarshalling ${what} ${errorMessage(error)}`, {
        cause: error,
      });
    }
  };
  const inclusions = read('resource.inclusions', 'included resources');
  const exclusions = read('resource.exclusions', 'excluded resources');
  const selectors = read('resource.selectors', 'resource selectors');
  for (const { selector = '' } of selectors) {
    try {
      parseSelector(selector);
    } catch (error) {
      const reason = `error parsing resource selector ${quote(selector)}: ${errorMessage(error)}`;
      throw new ArgoError('CONFIG_INVALID', reason, { cause: error });
    }
  }
  return new ResourcesFilter(exclusions, inclusions, selectors);
}
