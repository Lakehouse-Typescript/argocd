/** Which kinds an API server has, in which versions and with which verbs. */
import { mapConcurrent, throwIfAborted } from '../async.ts';
import type { ResourcesFilter } from '../controller/ports.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { compareStrings, getArray, getObject, getString, isObject } from '../json/index.ts';
import { type GroupVersionKind, toApiVersion } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ApiResource } from '../sync/types.ts';
import { KubernetesApiError } from './api-error.ts';
import type { KubeClient } from './client.ts';
import { PatchSchemas } from './patch-schema.ts';

/** The resources of one group and version, or why the server cannot list them. */
export interface GroupVersionResources {
  group: string;
  version: string;
  /** The version the server prefers for this group. */
  preferred: boolean;
  /** Also has subresources, named like `deployments/scale`. */
  resources: ApiResource[];
  /** Set when an extension API server does not answer. */
  error?: string;
}

/** Version of the API server. */
export interface ServerVersion {
  major: string;
  minor: string;
  /** Such as `v1.37.4+k3s1`. */
  gitVersion: string;
  platform: string;
}

/** A kind that can be listed and watched, with the selector to use for it. */
export interface WatchableResource extends ApiResource {
  labelSelector: string;
}

/** Asks for all resources in one answer. Servers before Kubernetes 1.26 ignore it and answer in the old form. */
const AGGREGATED = ['v2', 'v2beta1']
  .map((version) => `application/json;g=apidiscovery.k8s.io;v=${version};as=APIGroupDiscoveryList`)
  .concat('application/json')
  .join(',');

/** How long the resources of one group and version are remembered for {@link Discovery.resourceFor}. */
const MAX_AGE = 10_000;
const PARALLEL_REQUESTS = 10;

/** What the clients of Kubernetes ask for in these requests. */
const TIMEOUT = { timeout: '32s' };

/** Discovers what one API server serves. */
export class Discovery {
  readonly #client: KubeClient;
  readonly #logger: Logger;
  readonly #lists = new Map<string, { resources: Promise<ApiResource[]>; until: number }>();
  /** How the server merges lists. */
  readonly patchSchemas: PatchSchemas;

  constructor(client: KubeClient, logger: Logger = silentLogger) {
    this.#client = client;
    this.patchSchemas = new PatchSchemas(client);
    this.#logger = logger;
  }

  /** The version of the server. */
  async serverVersion(signal?: AbortSignal): Promise<ServerVersion> {
    const answer = await this.#client.requestJson({ path: '/version', query: TIMEOUT, signal });
    const text = (field: string): string => getString(answer, field);
    return {
      major: text('major'),
      minor: text('minor'),
      gitVersion: text('gitVersion'),
      platform: text('platform'),
    };
  }

  /** The version in the form Helm gets it: `v1.37.4`, without the suffixes of vendors. */
  async kubeVersion(signal?: AbortSignal): Promise<string> {
    let gitVersion: string;
    try {
      ({ gitVersion } = await this.serverVersion(signal));
    } catch (error) {
      throw wrap('failed to get server version', error);
    }
    const match = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(gitVersion);
    if (!match)
      throw new ArgoError(
        'KUBERNETES_API',
        `failed to parse server version: could not parse ${JSON.stringify(gitVersion)} as version`,
      );
    const parts = match.slice(1).filter((part) => part !== undefined);
    return `v${parts.map(Number).join('.')}`;
  }

  /** Everything the server has. Groups that fail are part of the result, see {@link GroupVersionResources.error}. */
  async groupVersions(signal?: AbortSignal): Promise<GroupVersionResources[]> {
    let result: GroupVersionResources[] = [];
    // A failing group often comes back quickly, for example while its server restarts.
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await this.#fetchAll(signal);
      if (result.every((entry) => entry.error === undefined)) break;
    }
    return result;
  }

  async #fetchAll(signal: AbortSignal | undefined): Promise<GroupVersionResources[]> {
    const core = await this.#fetchRoot('/api', signal);
    const groups = await this.#fetchRoot('/apis', signal);
    const entries = [...core.entries, ...groups.entries];
    if (core.aggregated && groups.aggregated) return entries;
    return mapConcurrent(entries, PARALLEL_REQUESTS, async (entry) => {
      try {
        return { ...entry, resources: await this.#fetchGroupVersion(entry.group, entry.version, signal) };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ...entry, error: errorMessage(error) };
      }
    });
  }

  async #fetchRoot(
    path: '/api' | '/apis',
    signal: AbortSignal | undefined,
  ): Promise<{ aggregated: boolean; entries: GroupVersionResources[] }> {
    let answer: unknown;
    try {
      answer = await this.#client.requestJson({
        path,
        query: TIMEOUT,
        headers: { Accept: AGGREGATED },
        signal,
      });
    } catch (error) {
      // An extension API server may have no core group.
      if (error instanceof KubernetesApiError && error.statusCode === 404)
        return { aggregated: true, entries: [] };
      throw error;
    }
    if (getString(answer, 'kind') === 'APIGroupDiscoveryList')
      return { aggregated: true, entries: getArray(answer, 'items').flatMap(parseAggregatedGroup) };
    const core = getArray(answer, 'versions').map((version, index) =>
      entryOf('', String(version), index === 0),
    );
    const named = getArray(answer, 'groups').flatMap((group) => {
      const preferred = getString(group, 'preferredVersion', 'version');
      return getArray(group, 'versions')
        .map((item) => getString(item, 'version'))
        .map((version) => entryOf(getString(group, 'name'), version, version === preferred));
    });
    return { aggregated: false, entries: path === '/api' ? core : named };
  }

  async #fetchGroupVersion(
    group: string,
    version: string,
    signal: AbortSignal | undefined,
  ): Promise<ApiResource[]> {
    const root = group === '' ? '/api' : `/apis/${encodeURIComponent(group)}`;
    let answer: unknown;
    try {
      answer = await this.#client.requestJson({
        path: `${root}/${encodeURIComponent(version)}`,
        query: TIMEOUT,
        signal,
      });
    } catch (error) {
      const isMissing = error instanceof KubernetesApiError && error.statusCode === 404;
      if (isMissing && group === '' && version === 'v1') return [];
      throw error;
    }
    return getArray(answer, 'resources').map((item) => ({
      name: getString(item, 'name'),
      namespaced: isObject(item) && item.namespaced === true,
      group,
      version,
      kind: getString(item, 'kind'),
      verbs: getArray(item, 'verbs').map(String),
    }));
  }

  /**
   * Finds how a kind is served. Throws a {@link KubernetesApiError} with status 404 when the server does not know the
   * kind, and 405 when it does not allow `verb` for it.
   */
  async resourceFor(gvk: GroupVersionKind, verb = '', signal?: AbortSignal): Promise<ApiResource> {
    const found = (await this.#find(gvk, verb, true)) ?? (await this.#find(gvk, verb, false));
    throwIfAborted(signal);
    if (typeof found === 'object') return found;
    const { group, kind } = gvk;
    const resource = group === '' ? kind : `${kind}.${group}`;
    const details = { ...(group === '' ? {} : { group }), kind };
    if (found === 'unsupported')
      throw new KubernetesApiError(
        `${verb} is not supported on resources of kind "${resource}"`,
        405,
        'MethodNotAllowed',
        details,
      );
    throw new KubernetesApiError(`${resource} "" not found`, 404, 'NotFound', details);
  }

  /** Looks in the remembered list, or in a new one. New kinds must be found as soon as their definition exists. */
  async #find(
    { group, version, kind }: GroupVersionKind,
    verb: string,
    useCache: boolean,
  ): Promise<ApiResource | 'unsupported' | undefined> {
    const key = toApiVersion(group, version);
    let list = this.#lists.get(key);
    const isFresh = list !== undefined && list.until > Date.now();
    if (useCache && !isFresh) return undefined;
    if (!useCache || !list) {
      // Several callers may wait for this list, so the signal of one of them must not end it.
      const resources = this.#fetchGroupVersion(group, version, undefined);
      list = { resources, until: Date.now() + MAX_AGE };
      this.#lists.set(key, list);
    }
    let resources: ApiResource[];
    try {
      resources = await list.resources;
    } catch (error) {
      if (this.#lists.get(key) === list) this.#lists.delete(key);
      throw wrap(`failed to discover server resources for group version ${key}`, error);
    }
    const matches = resources.filter((resource) => resource.kind === kind);
    const usable = matches.find((resource) => supportsVerb(resource, verb));
    if (usable || useCache) return usable;
    return matches.length > 0 ? 'unsupported' : undefined;
  }

  /**
   * All kinds that can be listed and watched. With `preferred` each kind comes once, in the version the server
   * prefers. Extension APIs that do not answer are left out; an error is thrown only when nothing was found at all.
   */
  async watchableResources(options: {
    preferred: boolean;
    filter?: ResourcesFilter;
    signal?: AbortSignal | undefined;
  }): Promise<WatchableResource[]> {
    const { preferred, filter, signal } = options;
    let entries: GroupVersionResources[];
    try {
      entries = await this.groupVersions(signal);
    } catch (error) {
      throw wrap('failed to discover server resources, zero resources returned', error);
    }
    const failures = entries
      .filter((entry) => entry.error !== undefined)
      .map((entry) => `${toApiVersion(entry.group, entry.version)}: ${entry.error}`)
      .sort(compareStrings);
    if (failures.length > 0) {
      const message = `unable to retrieve the complete list of server APIs: ${failures.join(', ')}`;
      if (failures.length === entries.length)
        throw new ArgoError(
          'KUBERNETES_API',
          `failed to discover server resources, zero resources returned: ${message}`,
        );
      this.#logger.error('Partial success when performing preferred resource discovery', { error: message });
    }
    const resources = preferred ? preferredResources(entries) : entries.flatMap((entry) => entry.resources);
    const { server } = this.#client;
    return resources
      .filter(({ group, kind }) => !filter?.isExcludedResource(group, kind, server))
      .filter((resource) => supportsVerb(resource, 'list') && supportsVerb(resource, 'watch'))
      .map((resource) => ({
        ...resource,
        labelSelector: filter?.getLabelSelector(resource.group, resource.kind, server) ?? '',
      }));
  }
}

/** The error of a cause with a text in front. API errors stay API errors, so that callers can tell them apart. */
export function wrap(prefix: string, error: unknown): ArgoError {
  const message = `${prefix}: ${errorMessage(error)}`;
  if (error instanceof KubernetesApiError)
    return new KubernetesApiError(message, error.statusCode, error.reason, error.details);
  return new ArgoError(error instanceof ArgoError ? error.code : 'KUBERNETES_API', message, { cause: error });
}

const entryOf = (group: string, version: string, preferred: boolean): GroupVersionResources => ({
  group,
  version,
  preferred,
  resources: [],
});

/** Whether a resource allows a verb. An empty verb and `*` match all. */
const supportsVerb = (resource: ApiResource, verb: string): boolean =>
  verb === '' ||
  verb === '*' ||
  resource.verbs.some((candidate) => candidate.toLowerCase() === verb.toLowerCase());

function parseAggregatedGroup(item: unknown): GroupVersionResources[] {
  const group = getString(item, 'metadata', 'name');
  let preferredFound = false;
  return getArray(item, 'versions').map((entry) => {
    const version = getString(entry, 'version');
    if (getString(entry, 'freshness') === 'Stale') {
      const error = `stale GroupVersion discovery: ${toApiVersion(group, version)}`;
      return { ...entryOf(group, version, false), error };
    }
    // The first version that is not stale is the preferred one.
    const result = entryOf(group, version, !preferredFound);
    preferredFound = true;
    for (const resource of getArray(entry, 'resources')) {
      const parent = {
        name: getString(resource, 'resource'),
        namespaced: getString(resource, 'scope') === 'Namespaced',
        group,
        version,
      };
      const kind = getString(resource, 'responseKind', 'kind');
      if (kind !== '') result.resources.push({ ...parent, kind, verbs: verbsOf(resource) });
      for (const sub of getArray(resource, 'subresources')) {
        const subKind = getString(sub, 'responseKind', 'kind');
        const name = `${parent.name}/${getString(sub, 'subresource')}`;
        if (getObject(sub, 'responseKind'))
          result.resources.push({ ...parent, name, kind: subKind, verbs: verbsOf(sub) });
      }
    }
    return result;
  });
}

const verbsOf = (resource: unknown): string[] => getArray(resource, 'verbs').map(String);

/** Each resource once: in the preferred version of its group, or else in the first version that has it. */
function preferredResources(entries: readonly GroupVersionResources[]): ApiResource[] {
  const selected = new Map<string, ApiResource>();
  for (const entry of entries) {
    for (const resource of entry.resources) {
      if (resource.name.includes('/')) continue;
      const key = `${resource.group}/${resource.name}`;
      if (!selected.has(key) || entry.preferred) selected.set(key, resource);
    }
  }
  return [...selected.values()];
}

/** The API versions in the form Helm gets them: every `group/version`, and with kinds every `group/version/Kind`. */
export function apiVersionStrings(resources: readonly GroupVersionKind[], includeKinds: boolean): string[] {
  const result = new Set<string>();
  for (const { group, version, kind } of resources) {
    const apiVersion = toApiVersion(group, version);
    result.add(apiVersion);
    if (includeKinds) result.add(`${apiVersion}/${kind}`);
  }
  return [...result].sort(compareStrings);
}
