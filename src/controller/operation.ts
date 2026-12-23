/** Runs the operations that applications ask for, with retries, timeouts and termination. */
import type { Application, OperationState } from '../api/types.ts';
import { retryDelay } from '../application/retry.ts';
import { throwIfAborted } from '../async.ts';
import { timestamp } from '../duration.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { isCompleted } from '../sync/task.ts';
import type { ApplicationWriter } from './application-writer.ts';
import type { ProjectSource } from './ports.ts';
import type { ApplicationSyncer } from './sync.ts';

/** Longest time until an operation in progress is looked at again. */
const POLL_MS = 30_000;

/** What {@link OperationRunner} works with. */
export interface OperationRunnerOptions {
  syncer: Pick<ApplicationSyncer, 'sync'>;
  projects: ProjectSource;
  writer: ApplicationWriter;
  /** Time after which a sync is terminated; 0 for no limit. */
  syncTimeoutMs?: number;
  /** Called when an operation has ended. */
  onCompleted?: (application: Application, state: OperationState) => void;
  logger?: Logger;
}

/** What became of an operation. */
export interface OperationProgress {
  /** Milliseconds until the application should be looked at again. */
  againAfterMs: number;
  /** The state that was stored; missing when the application is gone. */
  state?: OperationState | undefined;
}

/** Does the next step of operations. All progress is stored in the application, so any controller can go on. */
export class OperationRunner {
  readonly #options: OperationRunnerOptions;

  constructor(options: OperationRunnerOptions) {
    this.#options = options;
  }

  /** Starts, continues, retries or ends the operation of an application, as the API server has it now. */
  async step(application: Application, signal?: AbortSignal): Promise<OperationProgress> {
    const { syncTimeoutMs = 0 } = this.#options;
    const step = new OperationStep(this.#options, application, signal);
    let againAfterMs = POLL_MS;
    try {
      againAfterMs = await step.run();
    } catch (error) {
      throwIfAborted(signal);
      this.#options.logger?.error(`Operation failed unexpectedly: ${errorMessage(error)}`);
      await step.fail(errorMessage(error));
    }
    const { state } = step;
    if (syncTimeoutMs > 0 && state && state.phase !== 'Terminating')
      againAfterMs = Math.min(againAfterMs, Date.parse(state.startedAt) + syncTimeoutMs - Date.now());
    return { againAfterMs: Math.max(0, againAfterMs), state };
  }
}

class OperationStep {
  readonly #options: OperationRunnerOptions;
  readonly #application: Application;
  readonly #signal: AbortSignal | undefined;
  readonly #logger: Logger;
  /** Why this step ended the operation, if it did. */
  #terminationCause = '';
  state: OperationState | undefined;

  constructor(options: OperationRunnerOptions, application: Application, signal: AbortSignal | undefined) {
    this.#options = options;
    this.#application = application;
    this.#signal = signal;
    this.#logger = options.logger ?? silentLogger;
  }

  /** Returns the milliseconds until the next step. */
  async run(): Promise<number> {
    const { projects, syncer } = this.#options;
    const delay = await this.#begin();
    if (delay !== undefined || !this.state) return delay ?? POLL_MS;
    const isTerminating = this.state.phase === 'Terminating';

    let state: OperationState;
    try {
      const project = projects.getProject(this.#application);
      state = await syncer.sync({
        application: this.#application,
        project,
        state: this.state,
        signal: this.#signal,
      });
    } catch (error) {
      throwIfAborted(this.#signal);
      const message = `Failed to load application project: ${errorMessage(error)}`;
      state = { ...this.state, phase: 'Error', message };
    }
    if (state.phase === 'Failed' || state.phase === 'Error')
      state = isTerminating ? this.#afterTermination(state) : withRetry(state);
    // Somebody may have terminated the operation while we worked on it.
    await this.#save(state, state.phase === 'Running' ? 'Running' : undefined);
    return POLL_MS;
  }

  async fail(message: string): Promise<void> {
    if (this.state) await this.#save({ ...this.state, phase: 'Error', message });
  }

  async #save(state: OperationState, expected?: OperationState['phase']): Promise<void> {
    this.state = await this.#options.writer.saveOperation(this.#application, state, expected, this.#signal);
    if (this.state && isCompleted(this.state.phase))
      this.#options.onCompleted?.(this.#application, this.state);
  }

  /** Finds out where the operation stands. Returns the milliseconds to wait when there is nothing to do now. */
  async #begin(): Promise<number | undefined> {
    const { operation, status } = this.#application;
    const known = status?.operationState;
    if (!known || isCompleted(known.phase)) {
      const state: OperationState = { operation: operation ?? {}, phase: 'Running', startedAt: timestamp() };
      this.#logger.info('Initialized new operation');
      this.state = state;
      await this.#save(state, known?.phase);
      return undefined;
    }

    this.state = known;
    const { syncTimeoutMs = 0 } = this.#options;
    if (known.phase === 'Terminating') return undefined;
    if (syncTimeoutMs > 0 && Date.now() > Date.parse(known.startedAt) + syncTimeoutMs) {
      this.#terminationCause = 'controller sync timeout';
      this.#logger.info(`Terminating in-progress operation due to timeout. Started at: ${known.startedAt}`);
      const message = 'operation is terminating due to timeout';
      await this.#save({ ...known, phase: 'Terminating', message });
      return undefined;
    }
    // An operation that has ended but is still running is one that waits for its next attempt.
    if (known.phase === 'Running' && known.finishedAt) return this.#retry(known, known.finishedAt);
    return undefined;
  }

  async #retry(
    { finishedAt: _, syncResult: _result, ...state }: OperationState,
    finishedAt: string,
  ): Promise<number | undefined> {
    const { operation, retryCount = 0 } = state;
    let delay: number;
    try {
      delay = Date.parse(finishedAt) + retryDelay(operation.retry, retryCount) - Date.now();
    } catch (error) {
      await this.fail(errorMessage(error));
      return POLL_MS;
    }
    if (delay > 0) return delay;

    let detail = '';
    let next = operation;
    if (operation.retry?.refresh && operation.sync) {
      detail = ' with latest revisions';
      const { revision: _revision, revisions: _revisions, ...sync } = operation.sync;
      next = { ...operation, sync };
    }
    const message = `Retrying operation${detail}. Attempt #${retryCount}`;
    this.#logger.info(message);
    await this.#save({ ...state, operation: next, message }, 'Running');
    return undefined;
  }

  #afterTermination(state: OperationState): OperationState {
    const cause = this.#terminationCause;
    return withRetryCount(cause ? { ...state, message: `${state.message}, triggered by ${cause}` } : state);
  }
}

/** Lets a failed operation wait for its next attempt, if there is one left. */
function withRetry(state: OperationState): OperationState {
  const { operation, message = '' } = state;
  const retries = state.retryCount ?? 0;
  const { limit = 0 } = operation.retry ?? {};
  if (limit >= 0 && retries >= limit) return withRetryCount(state);
  const now = Date.now();
  try {
    const next = timestamp(now + retryDelay(operation.retry, retries));
    return {
      ...state,
      phase: 'Running',
      finishedAt: timestamp(now),
      retryCount: retries + 1,
      message: `${message}. Retrying attempt #${retries + 1} at ${next}.`,
    };
  } catch (error) {
    return { ...state, phase: 'Error', message: `${message} (failed to retry: ${errorMessage(error)})` };
  }
}

function withRetryCount(state: OperationState): OperationState {
  const { retryCount = 0, message = '' } = state;
  return retryCount > 0 ? { ...state, message: `${message} (retried ${retryCount} times).` } : state;
}
