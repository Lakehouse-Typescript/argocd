/** Everything the controller changes in applications. */
import type {
  Application,
  ApplicationCondition,
  ApplicationStatus,
  OperationPhase,
  OperationState,
} from '../api/types.ts';
import type { ApplicationClient } from '../application/client.ts';
import { mergeConditions, qualifiedName } from '../application/index.ts';
import type { ResourceStore } from '../application/store.ts';
import { sleep } from '../async.ts';
import { KubernetesApiError } from '../cluster/api-error.ts';
import { timestamp } from '../duration.ts';
import { errorMessage, isArgoError } from '../errors.ts';
import { equalJson, withoutEmpty } from '../json/index.ts';
import { createMergePatch } from '../json/patch.ts';
import { annotationOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { AuditEvent } from '../project/audit-log.ts';
import { isCompleted } from '../sync/task.ts';

/** Pause between attempts to store the state of an operation. */
const RETRY_MS = 1000;

const TOO_LARGE_MESSAGE =
  'Application status exceeds the Kubernetes resource size limit and could not be persisted. The displayed status may be stale. Reduce the number of managed resources, set ApplyOutOfSyncOnly=true, lower spec.revisionHistoryLimit, or split the Application.';

/** What {@link ApplicationWriter} works with. */
export interface ApplicationWriterOptions {
  client: ApplicationClient;
  /** Gets every change at once, so that the controller does not work with old versions. */
  store: Pick<ResourceStore<Application>, 'writeBack' | 'evict'>;
  /** Records a Kubernetes event about an application. */
  recordEvent: (application: Application, event: AuditEvent) => void;
  /** Called for an application that turned out to be deleted. */
  onGone?: (application: Application) => void;
  logger?: Logger;
}

/** Stores changes of applications. Unless noted otherwise, failures are only logged: the next refresh tries again. */
export class ApplicationWriter {
  readonly #options: ApplicationWriterOptions;

  constructor(options: ApplicationWriterOptions) {
    this.#options = options;
  }

  #logger(application: Application): Logger {
    return (this.#options.logger ?? silentLogger).with({ application: qualifiedName(application) });
  }

  recordEvent(application: Application, event: AuditEvent): void {
    this.#options.recordEvent(application, event);
  }

  /** The application as the API server has it now, or `undefined` when it is gone. Throws other failures. */
  async fresh(application: Application, signal?: AbortSignal): Promise<Application | undefined> {
    const { namespace = '', name = '' } = application.metadata;
    try {
      return await this.#options.client.get(namespace, name, signal);
    } catch (error) {
      this.#evictIfGone(application, error);
      if (isArgoError(error, 'NOT_FOUND')) return undefined;
      throw error;
    }
  }

  /** Changes an application and takes the result over into the store. Throws when that fails. */
  async patch(application: Application, type: 'json' | 'merge', patch: unknown): Promise<Application> {
    const { client, store } = this.#options;
    const { namespace = '', name = '' } = application.metadata;
    try {
      const patched = await client.patch(namespace, name, type, patch);
      store.writeBack(patched);
      return patched;
    } catch (error) {
      this.#evictIfGone(application, error);
      throw error;
    }
  }

  #evictIfGone(application: Application, error: unknown): void {
    if (!isArgoError(error, 'NOT_FOUND') || !this.#options.store.evict(application)) return;
    this.#logger(application).info('Forgot the application: it no longer exists on the API server');
    this.#options.onGone?.(application);
  }

  /** Stores a new status, and records an event when the sync status or the health has changed. */
  async saveStatus(application: Application, next: ApplicationStatus): Promise<void> {
    const logger = this.#logger(application);
    const status = this.#withHealthHistory(application, next);
    const patch = statusPatch(application, status);
    if (!patch) {
      logger.info('No status changes. Skipping patch');
      return;
    }
    try {
      await this.patch(application, 'merge', patch);
      logger.info('Update successful');
    } catch (error) {
      if (!(error instanceof KubernetesApiError) || error.statusCode !== 413) {
        logger.warn(`Error updating application: ${errorMessage(error)}`);
        return;
      }
      logger.warn(`${TOO_LARGE_MESSAGE} (${error.message})`);
      await this.setCondition(application, { type: 'UnknownError', message: TOO_LARGE_MESSAGE });
    }
  }

  #withHealthHistory(application: Application, next: ApplicationStatus): ApplicationStatus {
    const { sync, health } = application.status ?? {};
    const record = (message: string): void =>
      this.recordEvent(application, { type: 'Normal', reason: 'ResourceUpdated', message });
    const [oldSync = '', newSync = ''] = [sync?.status, next.sync?.status];
    if (oldSync !== newSync) record(`Updated sync status: ${oldSync} -> ${newSync}`);
    const [oldHealth = '', newHealth = ''] = [health?.status, next.health?.status];
    const isInline = !next.resourceHealthSource;
    if (oldHealth === newHealth) {
      // Without the health of the resources in the status, the message says what led to the current health. An update
      // for every other cause would not be worth a write.
      const message = isInline ? next.health?.message : health?.message;
      const { lastTransitionTime } = health ?? {};
      return { ...next, health: withoutEmpty({ ...next.health, message, lastTransitionTime }) };
    }
    const detail = next.health?.message ? ` (${next.health.message})` : '';
    record(`Updated health status: ${oldHealth} -> ${newHealth}${detail}`);
    return { ...next, health: withoutEmpty({ ...next.health, lastTransitionTime: timestamp() }) };
  }

  /** Adds a condition, in place of an older one of its type. */
  async setCondition(application: Application, condition: ApplicationCondition): Promise<void> {
    const existing = application.status?.conditions ?? [];
    if (existing.some(({ type, message }) => type === condition.type && message === condition.message))
      return;
    const conditions = mergeConditions(existing, [condition], [condition.type], timestamp());
    try {
      await this.patch(application, 'merge', { status: { conditions } });
    } catch (error) {
      this.#logger(application).error(`Unable to set application condition: ${errorMessage(error)}`);
    }
  }

  /**
   * Removes the annotation that asked for something and its timestamp. They stay when somebody asked once more in the
   * meantime.
   */
  async consumeRequest(application: Application, annotation: string, timeAnnotation: string): Promise<void> {
    const logger = this.#logger(application);
    try {
      await this.#removeRequest(application, annotation, timeAnnotation);
    } catch (error) {
      if (!isUnprocessable(error)) {
        logger.error(`Failed to remove annotation ${annotation}: ${errorMessage(error)}`);
        return;
      }
      const requested = annotationOf(application, timeAnnotation);
      if (requested === undefined) {
        logger.info(`Failed to remove annotation ${annotation} (removed externally?): ${error.message}`);
        return;
      }
      try {
        const current = await this.fresh(application);
        if (!current) return;
        const time = annotationOf(current, timeAnnotation);
        if (annotationOf(current, annotation) !== undefined && time !== undefined && time !== requested)
          logger.info(`New request arrived while processing: ${requested} was followed by ${time}`);
        else await this.#removeRequest(current, annotation, timeAnnotation);
      } catch (cause) {
        logger.error(`Failed to remove annotation ${annotation}: ${errorMessage(cause)}`);
      }
    }
  }

  async #removeRequest(application: Application, annotation: string, timeAnnotation: string): Promise<void> {
    const pathOf = (name: string): string => `/metadata/annotations/${name.replaceAll('/', '~1')}`;
    const time = annotationOf(application, timeAnnotation);
    const patch: object[] = [];
    if (time !== undefined)
      patch.push(
        { op: 'test', path: pathOf(timeAnnotation), value: time },
        { op: 'remove', path: pathOf(timeAnnotation) },
      );
    if (annotationOf(application, annotation) !== undefined)
      patch.push({ op: 'remove', path: pathOf(annotation) });
    if (patch.length > 0) await this.patch(application, 'json', patch);
  }

  /**
   * Stores the state of an operation, and tries again until that works. With an expected phase, a state that somebody
   * has changed to `Terminating` in the meantime stays. Returns what was stored, or `undefined` when the application
   * is gone.
   */
  async saveOperation(
    application: Application,
    state: OperationState,
    expectedPhase?: OperationPhase,
    signal?: AbortSignal,
  ): Promise<OperationState | undefined> {
    const logger = this.#logger(application);
    let next = isCompleted(state.phase) ? { ...state, finishedAt: timestamp() } : state;
    let expected = expectedPhase;
    const clearsOperation = isCompleted(next.phase) && application.operation !== undefined;
    if (!clearsOperation && equalJson(application.status?.operationState, next)) return next;
    while (true) {
      try {
        await this.patch(application, 'json', operationPatch(next, expected));
        break;
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return undefined;
        logger.warn(`Error patching application with operation state: ${errorMessage(error)}`);
        if (expected !== undefined && isUnprocessable(error)) {
          const current = await this.fresh(application, signal).catch(() => application);
          if (!current) return undefined;
          if (current !== application) {
            expected = current.status?.operationState?.phase;
            if (expected === 'Terminating') next = terminated(next);
          }
        }
      }
      await sleep(RETRY_MS, signal);
    }
    logger.info(`Updated operation (phase: ${next.phase})`);
    if (isCompleted(next.phase)) this.recordEvent(application, completionEvent(next));
    return next;
  }
}

const isUnprocessable = (error: unknown): error is KubernetesApiError =>
  error instanceof KubernetesApiError && error.statusCode === 422;

function statusPatch(application: Application, status: ApplicationStatus): object | undefined {
  // An empty summary is as good as none, so it is only written over another one.
  const patch = createMergePatch(
    { status: { summary: {}, ...application.status } },
    { status: { summary: {}, ...status } },
  );
  return Object.keys(patch).length > 0 ? patch : undefined;
}

const operationPatch = (state: OperationState, expected: OperationPhase | undefined): object[] => [
  ...(expected ? [{ op: 'test', path: '/status/operationState/phase', value: expected }] : []),
  { op: 'add', path: '/status/operationState', value: state },
  ...(isCompleted(state.phase) ? [{ op: 'add', path: '/operation', value: null }] : []),
];

function terminated({ finishedAt: _, ...state }: OperationState): OperationState {
  return { ...state, phase: 'Terminating', message: 'operation is terminating' };
}

function completionEvent({ operation, phase, message = '', syncResult }: OperationState): AuditEvent {
  const isPartial = (operation.sync?.resources?.length ?? 0) > 0;
  const { revision = '', revisions = [] } = syncResult ?? {};
  const target = syncResult ? ` to ${revisions.length > 0 ? revisions.join(',') : revision}` : '';
  const isSuccess = phase === 'Succeeded';
  return {
    type: isSuccess ? 'Normal' : 'Warning',
    reason: 'OperationCompleted',
    message: `${isPartial ? 'Partial sync' : 'Sync'} operation${target} ${isSuccess ? 'succeeded' : `failed: ${message}`}`,
  };
}
