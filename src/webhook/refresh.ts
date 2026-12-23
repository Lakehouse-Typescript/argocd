/** Finds the applications that a webhook event concerns and has the controller look at them again. */
import type { Application, ApplicationSource, AppProject, Repository } from '../api/types.ts';
import type { ApplicationClient } from '../application/client.ts';
import {
  drySourceOf,
  HYDRATE_ANNOTATION,
  HYDRATE_TIME_ANNOTATION,
  instanceName,
  isRefSource,
  qualifiedName,
  REFRESH_ANNOTATION,
  REFRESH_TIME_ANNOTATION,
  sameSource,
  sourcesOf,
} from '../application/index.ts';
import { haveRelevantChanges, refreshPathsOf } from '../application/paths.ts';
import type { ResourceStore } from '../application/store.ts';
import { sleep } from '../async.ts';
import type { StoredAppState } from '../cache/app-state.ts';
import { ArgoError, errorMessage, isArgoError, wrapError } from '../errors.ts';
import { normalizeGitUrl, sameUrl } from '../git/url.ts';
import type { Logger } from '../log.ts';
import type { MetricsRegistry } from '../metrics/registry.ts';
import { effectiveSourceIntegrity, isNamespaceEnabled } from '../project/index.ts';
import { manifestKey, type RepoCache } from '../repo/repo-cache.ts';
import type { Database, SettingsManager } from '../settings/index.ts';
import { readBitbucketChanges } from './bitbucket.ts';
import type { PushEvent, RegistryEvent } from './events.ts';
import {
  isRevisionWanted,
  isTargetMoved,
  normalizeOciUrl,
  repositoryUrlTest,
  type TextTest,
} from './targets.ts';
import type { TaskPool } from './task-pool.ts';

/** What {@link Refresher} works with. A `ServerContext` has all of it but `client`, `repoCache` and `metrics`. */
export interface RefresherOptions {
  /** Namespace of Argo CD itself. */
  readonly namespace: string;
  /** Patterns of the other namespaces that may have applications. */
  readonly applicationNamespaces: readonly string[];
  readonly applications: Pick<ResourceStore<Application>, 'values'>;
  readonly projects: Pick<ResourceStore<AppProject>, 'get'>;
  readonly client: Pick<ApplicationClient, 'patch'>;
  readonly settings: Pick<
    SettingsManager,
    | 'getAppInstanceLabelKey'
    | 'getInstallationId'
    | 'getTrackingMethod'
    | 'getWebhookRefreshJitterMs'
    | 'getWebhookRefreshJitterThreshold'
  >;
  readonly database: Pick<Database, 'getDestinationCluster'> & {
    readonly repositories: Pick<Database['repositories'], 'list'>;
  };
  readonly appState: Pick<StoredAppState, 'getClusterInfo'>;
  /** The cache of the repo server, where manifests move on to a new commit that does not concern them. */
  readonly repoCache: Pick<RepoCache, 'moveManifests'>;
  /** Leaves the cache alone, as the environment variable ARGOCD_WEBHOOK_MANIFEST_CACHE_WARM_DISABLED asks for. */
  readonly isCacheWarmingDisabled?: boolean;
  /** Another address of the API of Bitbucket Cloud, for tests. */
  readonly bitbucketCloudApi?: string;
  readonly metrics: MetricsRegistry;
  readonly logger: Logger;
}

/** Works on the events of webhooks. The requests for refreshes go through a pool of their own. */
export class Refresher {
  readonly #options: RefresherOptions;
  readonly #refreshes: TaskPool;
  readonly #requests;
  readonly #cacheAttempts;

  constructor(options: RefresherOptions, refreshes: TaskPool) {
    this.#options = options;
    this.#refreshes = refreshes;
    const { metrics } = options;
    this.#requests = metrics.counter({
      name: 'argocd_webhook_requests_total',
      help: 'Number of webhook requests received by repo.',
      labels: ['repo'],
    });
    this.#cacheAttempts = metrics.counter({
      name: 'argocd_webhook_store_cache_attempts_total',
      help: 'Number of attempts to store previously cached manifests triggered by a webhook event.',
      labels: ['repo', 'successful'],
    });
  }

  /** Has the applications refreshed that use an image or a chart that somebody pushed. */
  async handleRegistryEvent(event: RegistryEvent, signal: AbortSignal): Promise<void> {
    const { registry, repository, tag } = event;
    const { logger } = this.#options;
    const pushed = normalizeOciUrl(`${registry}/${repository}`);
    logger.info('Received registry webhook event', { repo: `oci://${registry}/${repository}`, tag });
    const isConcerned = ({ repoURL, chart, targetRevision = '' }: ApplicationSource): boolean =>
      (normalizeOciUrl(repoURL) === pushed ||
        (Boolean(chart) && normalizeOciUrl(`${repoURL.replace(/\/+$/, '')}/${chart}`) === pushed)) &&
      isRevisionWanted(tag, targetRevision);
    for (const application of this.#applications())
      if (allSourcesOf(application).some(isConcerned)) await this.#refresh(application, true, signal);
  }

  /** Has the applications refreshed that a push concerns, and keeps the manifests of the others valid. */
  async handlePush(event: PushEvent, signal: AbortSignal): Promise<void> {
    const { logger } = this.#options;
    const urls = [event.repositoryUrl, ...(event.otherUrl === undefined ? [] : [event.otherUrl])];
    const { revision } = event;
    for (const repo of urls) this.#requests.add([normalizeGitUrl(repo)]);
    const push = event.bitbucket ? { ...event, ...(await this.#askBitbucket(event, signal)) } : event;
    const { touchedHead } = push;
    logger.info('Received push event', { repo: event.repositoryUrl, revision, touchedHead });
    const applications = [...this.#applications()];
    for (const url of urls) {
      let isRepository: TextTest;
      try {
        isRepository = repositoryUrlTest(url);
      } catch (error) {
        logger.error(`Failed to get repoRegexp: ${errorMessage(error)}`);
        continue;
      }
      const mayWarmCache = this.#mayWarmCache(url) && push.before !== '' && push.after !== '';
      let count = 0;
      for (const application of applications) {
        const isConcerned = ({ repoURL, targetRevision }: ApplicationSource): boolean =>
          isTargetMoved(targetRevision, push) && isRepository(repoURL);
        const need = await this.#needOf(application, push, isConcerned, mayWarmCache);
        if (need) this.#enqueue(application, need === 'hydrate', ++count);
      }
    }
  }

  *#applications(): Generator<Application> {
    const { applications, namespace, applicationNamespaces } = this.#options;
    for (const application of applications.values())
      if (isNamespaceEnabled(application.metadata.namespace ?? '', namespace, applicationNamespaces))
        yield application;
  }

  async #askBitbucket(event: PushEvent, signal: AbortSignal): Promise<Partial<PushEvent>> {
    const { bitbucket, repositoryUrl } = event;
    const { logger, bitbucketCloudApi: cloudApi } = this.#options;
    if (!bitbucket) return {};
    try {
      const repository = this.#repositoryOf(repositoryUrl);
      const options = { repository, logger, signal, ...(cloudApi !== undefined && { cloudApi }) };
      return await readBitbucketChanges(event, bitbucket, options);
    } catch (error) {
      logger.warn(`error fetching Bitbucket changed files: ${errorMessage(error)}`);
      return {};
    }
  }

  #repositoryOf(url: string): Repository | undefined {
    return this.#options.database.repositories.list().find(({ repo = '' }) => sameUrl(repo, url));
  }

  #mayWarmCache(url: string): boolean {
    if (this.#options.isCacheWarmingDisabled) return false;
    try {
      return !this.#repositoryOf(url)?.webhookManifestCacheWarmDisabled;
    } catch (error) {
      this.#options.logger.error(`Failed to look up repository for ${url}: ${errorMessage(error)}`);
      return true;
    }
  }

  /** What an application needs after a push: new manifests from the dry source, a comparison, or nothing. */
  async #needOf(
    application: Application,
    push: PushEvent,
    isConcerned: (source: ApplicationSource) => boolean,
    mayWarmCache: boolean,
  ): Promise<'hydrate' | 'refresh' | undefined> {
    const { sourceHydrator } = application.spec;
    const isDry = (source: ApplicationSource): boolean =>
      sourceHydrator !== undefined && sameSource(source, drySourceOf(sourceHydrator));
    let need: 'refresh' | undefined;
    for (const source of allSourcesOf(application)) {
      if (!isConcerned(source)) continue;
      if (haveRelevantChanges(refreshPathsOf(application, source), push.changedFiles))
        return isDry(source) ? 'hydrate' : 'refresh';
      if (!mayWarmCache) continue;
      try {
        const isWarm = await this.#warmCache(application, source, push);
        // The manifests stay the same, but the hydrator has to see the new commit. The dry source may still need more.
        if (isWarm && sourceHydrator && !isDry(source)) need = 'refresh';
      } catch (error) {
        this.#options.logger.warn(
          `Failed to store cached manifests of previous revision: ${errorMessage(error)}`,
          { application: qualifiedName(application) },
        );
      }
    }
    return need;
  }

  /** Makes the cached manifests of a source valid for the new commit. Returns false when there are none. */
  async #warmCache(application: Application, source: ApplicationSource, push: PushEvent): Promise<boolean> {
    const { namespace, settings, database, appState, repoCache, projects, logger } = this.#options;
    const { spec } = application;
    if (sourcesOf(spec).some(isRefSource))
      throw new ArgoError(
        'UNIMPLEMENTED',
        'moving manifest cache is currently not supported for multi-source applications',
      );
    const cluster = await database.getDestinationCluster(spec.destination);
    const project = spec.project ? projects.get(`${namespace}/${spec.project}`) : undefined;
    if (spec.project && !project) throw new ArgoError('NOT_FOUND', `project "${spec.project}" not found`);
    const info = await appState.getClusterInfo(cluster.server);
    if (!info) throw new ArgoError('NOT_FOUND', 'error getting cluster info: cache: key is missing');
    const sourceIntegrity = project && effectiveSourceIntegrity(project, logger);
    const request = {
      applicationSource: source,
      kubeVersion: info.serverVersion ?? '',
      apiVersions: info.apiVersions ?? [],
      namespace: spec.destination.namespace ?? '',
      trackingMethod: settings.getTrackingMethod(),
      appLabelKey: settings.getAppInstanceLabelKey(),
      appName: instanceName(application, namespace),
      installationID: settings.getInstallationId(),
      ...(sourceIntegrity && { sourceIntegrity }),
    };
    const keyFor = (revision: string): string => manifestKey(request, revision, new Map());
    const repo = normalizeGitUrl(source.repoURL);
    let isMoved = false;
    try {
      isMoved = await repoCache.moveManifests(keyFor(push.before), keyFor(push.after));
      return isMoved;
    } catch (error) {
      throw wrapError('error setting new revision manifests', error);
    } finally {
      this.#cacheAttempts.add([repo, String(isMoved)]);
    }
  }

  /** Spreads the refreshes of many applications over some time, so that they do not all happen at once. */
  #enqueue(application: Application, hydrate: boolean, count: number): void {
    const { settings } = this.#options;
    const refresh = (signal: AbortSignal): Promise<void> => this.#refresh(application, hydrate, signal);
    const jitterMs = settings.getWebhookRefreshJitterMs();
    if (jitterMs > 0 && count > settings.getWebhookRefreshJitterThreshold())
      this.#refreshes.addLater(refresh, Math.random() * jitterMs);
    else this.#refreshes.add(refresh);
  }

  async #refresh(application: Application, hydrate: boolean, signal: AbortSignal): Promise<void> {
    const { client, logger } = this.#options;
    const { name = '', namespace = '' } = application.metadata;
    try {
      await requestRefresh(client, { namespace, name }, { hydrate, signal });
      logger.info(`Requested app '${name}' ${hydrate ? 'hydration' : 'refresh'}`);
    } catch (error) {
      if (signal.aborted) return;
      logger.warn(
        `Failed to ${hydrate ? 'hydrate' : 'refresh'} app '${name}' for controller reprocessing: ${errorMessage(error)}`,
      );
    }
  }
}

/** The sources of an application, with the one that is hydrated. */
const allSourcesOf = ({ spec }: Application): ApplicationSource[] =>
  spec.sourceHydrator ? [...sourcesOf(spec), drySourceOf(spec.sourceHydrator)] : sourcesOf(spec);

const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 100;

/** Has the controller compare an application again, and hydrate it as well if wanted. Returns the new application. */
export async function requestRefresh(
  client: Pick<ApplicationClient, 'patch'>,
  { namespace, name }: { readonly namespace: string; readonly name: string },
  options: {
    readonly hard?: boolean;
    readonly hydrate?: boolean;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<Application> {
  const { hard = false, hydrate = false, signal } = options;
  const type = hard ? 'hard' : 'normal';
  for (let attempt = 1; ; attempt++) {
    const now = new Date().toISOString();
    const annotations = {
      [REFRESH_ANNOTATION]: type,
      [REFRESH_TIME_ANNOTATION]: now,
      ...(hydrate && { [HYDRATE_ANNOTATION]: type, [HYDRATE_TIME_ANNOTATION]: now }),
    };
    try {
      return await client.patch(namespace, name, 'merge', { metadata: { annotations } }, signal);
    } catch (error) {
      if (!isArgoError(error, 'CONFLICT'))
        throw wrapError(`error patching annotations in application "${name}"`, error);
      if (attempt === MAX_ATTEMPTS) throw error;
      await sleep(RETRY_DELAY_MS, signal);
    }
  }
}
