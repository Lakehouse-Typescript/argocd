/** Dex as a child process that is kept running. */
import { type ChildProcess, spawn } from 'node:child_process';
import type { CliIo } from '../cli/io.ts';
import type { Logger } from '../log.ts';

/** How long Dex may take to end before it is killed. */
const GRACE_MS = 10_000;
const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 60_000;

/** Options of {@link DexProcess}. */
export interface DexProcessOptions {
  readonly file: string;
  readonly args: readonly string[];
  readonly io: Pick<CliIo, 'cwd' | 'env' | 'stdout' | 'stderr'>;
  readonly logger: Logger;
}

/**
 * Runs Dex, one process at a time. When it ends by itself, it is started again after a while, which the original does
 * not do.
 */
export class DexProcess implements AsyncDisposable {
  readonly #options: DexProcessOptions;
  #child: ChildProcess | undefined;
  /** Resolved when the last process has ended. */
  #ended: Promise<unknown> = Promise.resolve();
  #timer: NodeJS.Timeout | undefined;
  #waitMs = MIN_WAIT_MS;
  /** Everything that starts and stops the process happens one after the other. */
  #last: Promise<void> = Promise.resolve();
  #isClosed = false;

  constructor(options: DexProcessOptions) {
    this.#options = options;
  }

  /** Ends the process if there is one, calls `prepare`, and starts a new one. */
  restart(prepare: () => Promise<void>): Promise<void> {
    return this.#inOrder(async () => {
      await this.#end();
      if (this.#isClosed) return;
      await prepare();
      this.#waitMs = MIN_WAIT_MS;
      this.#start();
    });
  }

  /** Ends the process. */
  stop(): Promise<void> {
    return this.#inOrder(() => this.#end());
  }

  [Symbol.asyncDispose](): Promise<void> {
    this.#isClosed = true;
    return this.stop();
  }

  #inOrder(work: () => Promise<void>): Promise<void> {
    const done = this.#last.then(work);
    this.#last = done.catch(() => undefined);
    return done;
  }

  #start(): void {
    const { file, args, io } = this.#options;
    const child = spawn(file, args, { cwd: io.cwd, env: io.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const started = performance.now();
    child.stdout.pipe(io.stdout, { end: false });
    child.stderr.pipe(io.stderr, { end: false });
    const ended = new Promise<string>((resolve) => {
      child.on('error', (error) => {
        // Without an id the process has not even started, so it does not end either.
        if (child.pid === undefined) resolve(error.message);
      });
      child.once('close', (status, signal) =>
        resolve(signal === null ? `exit status ${status}` : `signal ${signal}`),
      );
    });
    this.#child = child;
    this.#ended = ended;
    void ended.then((reason) => {
      if (this.#child === child) this.#startLater(reason, performance.now() - started);
    });
  }

  /** The process has ended although nobody has told it to. */
  #startLater(reason: string, workedMs: number): void {
    this.#child = undefined;
    if (workedMs > MAX_WAIT_MS) this.#waitMs = MIN_WAIT_MS;
    this.#options.logger.error(`dex has ended: ${reason}. It starts again in ${this.#waitMs / 1000} s`);
    this.#timer = setTimeout(() => this.#start(), this.#waitMs);
    this.#waitMs = Math.min(this.#waitMs * 2, MAX_WAIT_MS);
  }

  async #end(): Promise<void> {
    clearTimeout(this.#timer);
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), GRACE_MS);
    await this.#ended;
    clearTimeout(timer);
  }
}
