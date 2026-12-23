/** What the workers of the controller do with one application or one project. */
import type { Application, AppProject, OperationState } from '../api/types.ts';
import type { ApplicationClient } from '../application/client.ts';
import { projectOf, qualifiedName, RESOURCES_FINALIZER } from '../application/index.ts';
import { type ResourceStore, storeKey } from '../application/store.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isAppNamespacePermitted } from '../project/permissions.ts';
import type { ApplicationWriter } from './application-writer.ts';
import type { ApplicationDeleter } from './deletion.ts';
import type { OperationRunner } from './operation.ts';
import type { ControllerMetrics, ProjectSource } from './ports.ts';
import {
  type ApplicationRefresher,
  planRefresh,
  REFRESH_LEVEL,
  type RefreshLevel,
  type RefreshTimeouts,
} from './refresh.ts';

/** Longest time to look for the applications of a project that is being deleted. */
const LOOKUP_TIMEOUT_MS = 30_000;
/** Pause until the next attempt to let go of a project. */
const PROJECT_RETRY_MS = 10_000;

/** Asks the controller for more work. Keys are `namespace/name`. */
export interface Scheduler {
  /** Without a level, the refresh only happens when the application needs one. */
  requestRefresh(key: string, level?: RefreshLevel, afterMs?: number): void;
  /** Level that was asked for since the last call, if any. */
  takeRequest(key: string): RefreshLevel | undefined;
  enqueueOperation(key: string, afterMs?: number): void;
  enqueueProject(key: string, afterMs?: number): void;
}

/** What {@link ApplicationReconciler} works with. */
export interface ApplicationReconcilerOptions {
  client: ApplicationClient;
  applications: ResourceStore<Application>;
  projects: ResourceStore<AppProject>;
  projectSource: ProjectSource;
  writer: ApplicationWriter;
  refresher: Pick<ApplicationRefresher, 'refresh'>;
  runner: Pick<OperationRunner, 'step'>;
  deleter: Pick<ApplicationDeleter, 'step'>;
  scheduler: Scheduler;
  timeouts: RefreshTimeouts;
  /** Namespace of Argo CD itself. */
  namespace: string;
  /** Whether applications may live in a namespace. */
  isNamespaceAllowed: (namespace: string) => boolean;
  metrics?: Pick<ControllerMetrics, 'countReconciliation'>;
  logger?: Logger;
}

/** True when there is an operation to run, or an application to delete. */
export const needsOperation = ({ operation, metadata }: Application): boolean =>
  operation !== undefined || metadata.deletionTimestamp !== undefined;

/** Works on applications and projects one step at a time. */
export class ApplicationReconciler {
  readonly #options: ApplicationReconcilerOptions;
  readonly #logger: Logger;

  constructor(options: ApplicationReconcilerOptions) {
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Refreshes an application if it needs that. */
  async refresh(key: string, signal?: AbortSignal): Promise<void> {
    const { applications, refresher, scheduler, timeouts, metrics } = this.#options;
    const application = applications.get(key);
    if (!application) return; // It was deleted after somebody had added it to the queue.
    const plan = planRefresh(application, timeouts, () => scheduler.takeRequest(key));
    if (!plan) return;
    const started = performance.now();
    let server = '';
    try {
      server = await refresher.refresh(application, plan, signal);
    } finally {
      metrics?.countReconciliation(application, server, performance.now() - started);
    }
  }

  /** Does the next step of an operation or of a deletion. */
  async operate(key: string, signal?: AbortSignal): Promise<void> {
    const { applications, writer, runner, scheduler } = this.#options;
    const known = applications.get(key);
    if (!known || !needsOperation(known)) return;
    const logger = this.#logger.with({ application: qualifiedName(known) });
    let application: Application | undefined;
    try {
      // The store may lag behind, which would run an operation twice.
      application = await writer.fresh(known, signal);
    } catch (error) {
      logger.error(`Failed to retrieve latest application state: ${errorMessage(error)}`);
      return;
    }
    if (application?.operation) {
      const { againAfterMs } = await runner.step(application, signal);
      scheduler.enqueueOperation(key, againAfterMs);
    } else if (application?.metadata.deletionTimestamp) await this.#delete(application, logger, signal);
  }

  /** Call this when an operation has ended: its application is compared once more. */
  readonly onOperationCompleted = (application: Application, { operation }: OperationState): void => {
    const { sync } = application.operation ?? {};
    if (!sync || sync.dryRun) return;
    const isAutomated = operation.initiatedBy?.automated === true;
    // An automated sync has just used the latest revision, whereas a user may have named one.
    const level = isAutomated ? REFRESH_LEVEL.latest : REFRESH_LEVEL.resolve;
    this.#options.scheduler.requestRefresh(storeKey(application), level);
  };

  async #delete(application: Application, logger: Logger, signal: AbortSignal | undefined): Promise<void> {
    const { deleter, projectSource, scheduler, writer, namespace } = this.#options;
    try {
      const project = projectSource.getProject(application);
      const isDone = await deleter.step({ application, project, signal });
      if (isDone) scheduler.enqueueProject(`${namespace}/${projectOf(application)}`);
    } catch (error) {
      if (signal?.aborted) return;
      const message = errorMessage(error);
      logger.error(`Unable to delete application resources: ${message}`);
      await writer.setCondition(application, { type: 'DeletionError', message });
      writer.recordEvent(application, {
        type: 'Warning',
        reason: 'StatusRefreshed',
        message: `Unable to delete application resources: ${message}`,
      });
    }
  }

  /** Lets a project go that is being deleted, once no application needs it. */
  async finalizeProject(key: string, signal?: AbortSignal): Promise<void> {
    const { projects, scheduler } = this.#options;
    const project = projects.get(key);
    const { deletionTimestamp, finalizers = [] } = project?.metadata ?? {};
    if (!project || !deletionTimestamp || !finalizers.includes(RESOURCES_FINALIZER)) return;
    try {
      await this.#releaseProject(project, signal);
    } catch (error) {
      if (signal?.aborted) return;
      this.#logger.warn(`Failed to finalize project deletion: ${errorMessage(error)}`);
      scheduler.enqueueProject(key, PROJECT_RETRY_MS);
    }
  }

  async #releaseProject(project: AppProject, signal: AbortSignal | undefined): Promise<void> {
    const { applications, client } = this.#options;
    const { name = '', finalizers = [] } = project.metadata;
    const known = [...applications.values()].filter((application) => this.#usesProject(application, project));
    const user = await this.#findUser(project, known, signal);
    if (user) {
      this.#logger.info(`Project ${name} is still referenced by application ${qualifiedName(user)}`);
      return;
    }
    const remaining = finalizers.filter((finalizer) => finalizer !== RESOURCES_FINALIZER);
    await client.patchProject(name, { metadata: { finalizers: remaining } }, signal);
  }

  /** The first of the applications that really exists and uses the project. */
  async #findUser(
    project: AppProject,
    known: readonly Application[],
    signal: AbortSignal | undefined,
  ): Promise<Application | undefined> {
    const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (const application of known) {
      const current = await this.#options.writer.fresh(application, limit);
      if (current && this.#usesProject(current, project)) return current;
    }
    return undefined;
  }

  #usesProject(application: Application, project: AppProject): boolean {
    const { isNamespaceAllowed, namespace } = this.#options;
    return (
      projectOf(application) === project.metadata.name &&
      isNamespaceAllowed(application.metadata.namespace ?? '') &&
      isAppNamespacePermitted(project, application, namespace)
    );
  }
}
