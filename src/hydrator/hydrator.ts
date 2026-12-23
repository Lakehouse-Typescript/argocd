/** Renders the manifests of applications and has them committed to a branch, from which they are synced. */
import type { Application, AppProject, RevisionMetadata, SourceHydratorStatus } from '../api/types.ts';
import {
  drySourceOf,
  HYDRATE_ANNOTATION,
  HYDRATE_TIME_ANNOTATION,
  hydrateToSourceOf,
  qualifiedName,
  REFRESH_ANNOTATION,
  REFRESH_TIME_ANNOTATION,
} from '../application/index.ts';
import { mapConcurrent, retry, throwIfAborted } from '../async.ts';
import { KubernetesApiError } from '../cluster/api-error.ts';
import { hydrationMetadata, renderCommitMessage } from '../commit/metadata.ts';
import type { PathDetails } from '../commit/types.ts';
import { timestamp } from '../duration.ts';
import { ArgoError, errorMessage, isArgoError, withContext, wrapError } from '../errors.ts';
import { hasIntegrityCriteria } from '../git/source-integrity.ts';
import { sanitizeRepoUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { effectiveSourceIntegrity, integrityError } from '../project/source-integrity.ts';
import type { ManifestResponse } from '../repo/types.ts';
import { removeAppInstance } from '../tracking/index.ts';
import { decide, isOlderThan, type RevisionCheck } from './decision.ts';
import { hydrationKey, logFieldsOf } from './key.ts';
import { type HydratedApplication, type HydratorOptions, isHydrated } from './ports.ts';
import { errorOfOthers, projectNameOf, validate } from './validation.ts';

/** Applications of a group whose manifests are rendered at the same time. */
const MAX_RENDERING = 20;
/** Applications of a group whose status is stored at the same time. */
const MAX_STORING = 10;

const REFRESH_ATTEMPTS = 5;
const REFRESH_RETRY_MS = 100;

/** Applications that share a commit, with their projects by name. */
interface Group {
  applications: readonly HydratedApplication[];
  first: HydratedApplication;
  projects: ReadonlyMap<string, AppProject>;
  logger: Logger;
  signal: AbortSignal | undefined;
}

/** What became of a group. `drySha` is empty when it could not be found out. */
interface Outcome {
  drySha: string;
  hydratedSha: string;
  /** The errors by the qualified name of the application. */
  errors: ReadonlyMap<string, unknown>;
}

/** The manifests of an application at a commit. */
interface Rendered {
  drySha: string;
  details: PathDetails;
}

/** Decides which applications need hydration, and hydrates them in groups. */
export class Hydrator {
  readonly #options: HydratorOptions;
  readonly #logger: Logger;

  constructor(options: HydratorOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /**
   * Checks whether an application needs hydration. Returns the key of its group in that case, for {@link hydrate}.
   * Otherwise a request for hydration in the annotations of the application is done with, and is removed.
   */
  async evaluate(application: Application, signal?: AbortSignal): Promise<string | undefined> {
    if (!isHydrated(application)) return undefined;
    const logger = this.#logger.with({ application: qualifiedName(application) });
    const { isNeeded, reason, isRunning, revision } = await decide(application, (isRequested) =>
      this.#checkRevision(application, isRequested, logger, signal),
    );
    const { currentOperation, lastComparedDryRevision } = application.status?.sourceHydrator ?? {};
    if (revision && revision !== lastComparedDryRevision) {
      await this.#save(application, { lastComparedDryRevision: revision });
    }
    // The controller that worked on it may have been stopped.
    const isStuck = isRunning && isOlderThan(currentOperation?.startedAt, this.#options.refreshTimeoutMs);
    if (isNeeded || isStuck) {
      logger.info('Hydrating app', { reason });
      return hydrationKey(application.spec.sourceHydrator);
    }
    logger.debug('Skipping hydration', { reason });
    if (!isRunning) await this.#consumeRequest(application);
    return undefined;
  }

  async #checkRevision(
    application: HydratedApplication,
    noRevisionCache: boolean,
    logger: Logger,
    signal: AbortSignal | undefined,
  ): Promise<RevisionCheck | undefined> {
    const source = drySourceOf(application.spec.sourceHydrator);
    try {
      const { revisions, haveChanges } = await this.#options.manifests.checkRevisions({
        application,
        project: this.#options.projects.getProject(application),
        sources: [source],
        revisions: [source.targetRevision ?? ''],
        noRevisionCache,
        sendRuntimeState: false,
        signal,
      });
      const [revision] = revisions;
      if (revision) return { hasChanges: haveChanges, revision };
      throw new ArgoError('INTERNAL', 'resolved revision is empty for dry source');
    } catch (error) {
      throwIfAborted(signal);
      logger.warn('Failed to check for new revision changes', { error: errorMessage(error) });
      return undefined;
    }
  }

  /**
   * Renders the manifests of all applications in a group, commits them, and stores the outcome in the applications.
   * Never call it twice at the same time for the same key. It only fails when it is aborted; the applications are
   * then hydrated again after the refresh timeout.
   */
  async hydrate(key: string, signal?: AbortSignal): Promise<void> {
    const found = [...this.#options.applications()]
      .filter(isHydrated)
      .filter(({ spec }) => hydrationKey(spec.sourceHydrator) === key);
    if (!found[0]) return;
    const logger = this.#logger.with(logFieldsOf(found[0].spec.sourceHydrator));
    const applications = await this.#markHydrating(found);
    const [first] = applications;
    if (!first) return;

    // Nothing is committed unless all applications are fine: a commit with a part of them would look complete.
    const { projects, errors } = validate(applications, this.#options.projects);
    const outcome =
      errors.size > 0
        ? { drySha: '', hydratedSha: '', errors }
        : await this.#render({ applications, first, projects, logger, signal });
    if (outcome.errors.size === 0) {
      await mapConcurrent(applications, MAX_STORING, (application) => this.#succeed(application, outcome));
      logger.debug('Successfully hydrated apps', { drySHA: outcome.drySha });
      return;
    }
    throwIfAborted(signal);
    const generic = errorOfOthers(outcome.errors);
    await mapConcurrent(applications, MAX_STORING, async (application) => {
      const name = qualifiedName(application);
      const error = outcome.errors.get(name);
      if (error !== undefined) {
        logger.error(`failed to hydrate app: ${errorMessage(error)}`, { application: name });
      }
      await this.#fail(application, outcome.drySha, error ?? generic);
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Status

  /** Stores changes of the hydration status, and returns the application with them. */
  async #save(application: HydratedApplication, changes: SourceHydratorStatus): Promise<HydratedApplication> {
    const sourceHydrator = { ...application.status?.sourceHydrator, ...changes };
    const status = { ...application.status, sourceHydrator };
    await this.#options.writer.saveStatus(application, status);
    return { ...application, status };
  }

  #consumeRequest(application: Application): Promise<void> {
    return this.#options.writer.consumeRequest(application, HYDRATE_ANNOTATION, HYDRATE_TIME_ANNOTATION);
  }

  #markHydrating(applications: readonly HydratedApplication[]): Promise<HydratedApplication[]> {
    const startedAt = timestamp();
    return mapConcurrent(applications, MAX_STORING, async (application) => {
      // One that got stuck keeps its start, so that people see for how long it has been going on.
      if (application.status?.sourceHydrator?.currentOperation?.phase === 'Hydrating') return application;
      const { sourceHydrator } = application.spec;
      return await this.#save(application, {
        currentOperation: { startedAt, phase: 'Hydrating', message: '', sourceHydrator },
      });
    });
  }

  async #fail(application: HydratedApplication, drySha: string, error: unknown): Promise<void> {
    const { currentOperation } = application.status?.sourceHydrator ?? {};
    await this.#save(application, {
      currentOperation: {
        ...currentOperation,
        phase: 'Failed',
        finishedAt: timestamp(),
        message: `Failed to hydrate: ${errorMessage(error)}`,
        ...(drySha ? { drySHA: drySha } : {}),
      },
      ...(drySha ? { lastComparedDryRevision: drySha } : {}),
    });
    await this.#consumeRequest(application);
  }

  async #succeed(application: HydratedApplication, { drySha, hydratedSha }: Outcome): Promise<void> {
    const { startedAt, sourceHydrator } = application.status?.sourceHydrator?.currentOperation ?? {};
    const result = {
      drySHA: drySha,
      hydratedSHA: hydratedSha,
      ...(sourceHydrator ? { sourceHydrator } : {}),
    };
    await this.#save(application, {
      currentOperation: {
        ...(startedAt ? { startedAt } : {}),
        finishedAt: timestamp(),
        phase: 'Hydrated',
        message: '',
        ...result,
      },
      lastComparedDryRevision: drySha,
      lastSuccessfulOperation: result,
    });
    await this.#consumeRequest(application);
    await this.#requestRefresh(application);
  }

  /** Has the new commit synced. The annotation also reaches a controller that is responsible for other clusters. */
  async #requestRefresh(application: Application): Promise<void> {
    const patch = (): Promise<unknown> => {
      const annotations = {
        [REFRESH_ANNOTATION]: 'normal',
        [REFRESH_TIME_ANNOTATION]: new Date().toISOString(),
      };
      return this.#options.writer.patch(application, 'merge', { metadata: { annotations } });
    };
    try {
      await retry(patch, {
        attempts: REFRESH_ATTEMPTS,
        delayMs: REFRESH_RETRY_MS,
        isRetryable: (error) => error instanceof KubernetesApiError && error.statusCode === 409,
      });
    } catch (error) {
      this.#logger.error('Failed to request app refresh after hydration', {
        application: qualifiedName(application),
        error: errorMessage(error),
      });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Manifests

  async #render(group: Group): Promise<Outcome> {
    const { applications, first, signal } = group;
    const errors = new Map<string, unknown>();
    // The first application determines the commit, so that all are rendered from the same one.
    const [main] = await this.#renderAll(group, [first], '', errors);
    if (!main) return { drySha: '', hydratedSha: '', errors };
    const { drySha } = main;
    const previous = first.status?.sourceHydrator?.lastSuccessfulOperation;
    if (previous && drySha === (previous.drySHA ?? '')) {
      group.logger.debug('Skipping hydration since the DRY commit was already hydrated', { drySHA: drySha });
      return { drySha, hydratedSha: previous.hydratedSHA ?? '', errors };
    }
    const others = await this.#renderAll(group, applications.slice(1), drySha, errors);
    if (errors.size > 0) return { drySha, hydratedSha: '', errors };
    try {
      const paths = [main, ...others].map(({ details }) => details);
      return { drySha, hydratedSha: await this.#commit(group, drySha, paths), errors };
    } catch (error) {
      throwIfAborted(signal);
      for (const application of applications) errors.set(qualifiedName(application), error);
      return { drySha, hydratedSha: '', errors };
    }
  }

  /** Renders some applications of a group. An error is added to `errors` and stops all the others. */
  async #renderAll(
    { projects, signal }: Group,
    applications: readonly HydratedApplication[],
    revision: string,
    errors: Map<string, unknown>,
  ): Promise<Rendered[]> {
    const failure = new AbortController();
    const stop = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
    try {
      return await mapConcurrent(applications, MAX_RENDERING, async (application) => {
        try {
          return await this.#renderOne(application, revision, projects, stop);
        } catch (error) {
          // That one was stopped because of another says nothing about it.
          if (!stop.aborted || !isArgoError(error, 'ABORTED')) {
            errors.set(qualifiedName(application), wrapError('failed to get manifests', error));
          }
          failure.abort();
          throw error;
        }
      });
    } catch {
      throwIfAborted(signal);
      return [];
    }
  }

  async #renderOne(
    application: HydratedApplication,
    revision: string,
    projects: ReadonlyMap<string, AppProject>,
    signal: AbortSignal,
  ): Promise<Rendered> {
    const { sourceHydrator } = application.spec;
    const source = drySourceOf(sourceHydrator);
    const project = projects.get(projectNameOf(application));
    if (!project) throw new ArgoError('INTERNAL', `no project for ${qualifiedName(application)}`);
    const name = quote(qualifiedName(application));
    const { objects, responses } = await withContext(
      `failed to get repo objects for app ${name}: failed to get repo objects`,
      this.#options.manifests.load({
        application,
        project,
        sources: [source],
        revisions: [revision || (source.targetRevision ?? '')],
        noCache: true,
        noRevisionCache: true,
        sendRuntimeState: false,
        signal,
      }),
    );
    const [response = {}] = responses;
    if (hasIntegrityCriteria(effectiveSourceIntegrity(project, this.#logger), [source])) {
      assertVerified(name, response);
    }
    const trackingMethod = this.#options.settings.getTrackingMethod();
    const manifests = objects.map((object) => ({
      manifestJSON: stringifyJson(removeAppInstance(object, trackingMethod)),
    }));
    const { revision: drySha = '', commands = [] } = response;
    return { drySha, details: { path: sourceHydrator.syncSource.path, manifests, commands } };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Commit

  /** Has the manifests committed and returns the commit. */
  async #commit(group: Group, drySha: string, paths: PathDetails[]): Promise<string> {
    const { first, projects, logger, signal } = group;
    const { settings, repositories, commitService } = this.#options;
    const { drySource, syncSource } = first.spec.sourceHydrator;
    const { repoURL, targetRevision: targetBranch = '' } = hydrateToSourceOf(first.spec.sourceHydrator);
    // Applications of several projects can only use credentials that all projects may use.
    const [project = '', ...otherProjects] = projects.keys();
    const owner = otherProjects.length > 0 ? '' : project;

    const metadata = await withContext(
      `failed to get revision metadata for ${quote(drySha)}`,
      this.#revisionMetadata(drySource.repoURL, owner, drySha, signal),
    );
    let repo = await withContext(
      'failed to get hydrator credentials',
      repositories.getWriteRepository(repoURL, owner),
    );
    if (!repo) {
      logger.warn('no credentials found for repo, continuing without credentials');
      repo = { repo: repoURL };
    }
    const template = read(
      'failed to get hydrated commit message template: failed to get sourceHydrator commit message template key',
      () => settings.getSourceHydratorCommitMessageTemplate(),
    );
    const commitMessage = read(
      `failed to get hydrator commit templated message: failed to parse template ${template}`,
      () => renderCommitMessage(template, hydrationMetadata(drySource.repoURL, drySha, metadata, logger)),
    );
    const request = {
      repo,
      syncBranch: syncSource.targetBranch,
      targetBranch,
      drySha,
      commitMessage,
      paths,
      dryCommitMetadata: metadata,
      readmeMessage: read(
        'failed to get hydrated readme message template: failed to get sourceHydrator README message template',
        () => settings.getHydratorReadmeTemplate(),
      ),
      authorName: read('failed to get commit author name: failed to get commit author name', () =>
        settings.getCommitAuthorName(),
      ),
      authorEmail: read('failed to get commit author email: failed to get commit author email', () =>
        settings.getCommitAuthorEmail(),
      ),
    };
    const { hydratedSha = '' } = await withContext(
      'failed to commit hydrated manifests',
      commitService.commitHydratedManifests(request, signal ? { signal } : {}),
    );
    return hydratedSha;
  }

  async #revisionMetadata(
    repoUrl: string,
    project: string,
    revision: string,
    signal: AbortSignal | undefined,
  ): Promise<RevisionMetadata> {
    const { repositories, repoService } = this.#options;
    const repo = await withContext(
      `failed to get repository ${quote(sanitizeRepoUrl(repoUrl))}`,
      repositories.getRepository(repoUrl, project),
    );
    return await withContext(
      'failed to get revision metadata',
      repoService.getRevisionMetadata({ repo, revision }, signal ? { signal } : {}),
    );
  }
}

/** Fails unless the signature of the commit was checked and is one that the project accepts. */
function assertVerified(name: string, { revision = '', sourceIntegrityResult }: ManifestResponse): void {
  const subject = `for app ${name} dry revision ${quote(revision)}`;
  if (!sourceIntegrityResult) {
    const text = `source integrity verification required but not performed ${subject}`;
    throw new ArgoError('FAILED_PRECONDITION', text);
  }
  const error = integrityError(sourceIntegrityResult);
  if (error) throw wrapError(`source integrity verification failed ${subject}`, error);
}

/** Calls a getter and puts the context before the message of its error. */
function read(context: string, get: () => string): string {
  try {
    return get();
  } catch (error) {
    throw wrapError(context, error);
  }
}
