/** Runs the server programs in this process. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { TestContext } from 'node:test';
import type { CliIo } from '../../src/cli/io.ts';
import type { Environment } from '../../src/env.ts';
import { loadProgram, type ProgramRunner } from '../../src/programs/index.ts';

/** What a program has done. */
export interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A program that runs. */
export interface RunningProgram {
  /** What it has written to standard output so far. */
  readonly output: () => string;
  /** What it has written to standard error so far: the log. */
  readonly log: () => string;
  /** Waits until the log has a text. */
  readonly logs: (text: string) => Promise<void>;
  /** Tells it to stop, and waits until it has ended. */
  readonly stop: () => Promise<Outcome>;
  readonly done: Promise<Outcome>;
}

/** Longest time to wait for a line in a log. */
const TIMEOUT_MS = 20_000;

class Output extends Writable {
  text = '';
  readonly #listeners = new Set<() => void>();

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.text += chunk.toString();
    for (const listener of this.#listeners) listener();
    callback();
  }

  until(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`"${text}" is not in the log:\n${this.text}`)),
        TIMEOUT_MS,
      );
      const check = (): void => {
        if (!this.text.includes(text)) return;
        clearTimeout(timer);
        this.#listeners.delete(check);
        resolve();
      };
      this.#listeners.add(check);
      check();
    });
  }
}

/** Starts a program by its name, or one that is made for a test. */
export function startProgram(
  name: string | ProgramRunner,
  args: readonly string[],
  { env = {}, cwd = '/' }: { env?: Environment; cwd?: string } = {},
): RunningProgram {
  const [stdout, stderr] = [new Output(), new Output()];
  const controller = new AbortController();
  const io: CliIo = {
    stdin: Readable.from([]),
    stdout,
    stderr,
    env,
    cwd,
    isInputTerminal: false,
    isOutputTerminal: false,
    isErrorTerminal: false,
    signal: controller.signal,
    openBrowser: async () => undefined,
  };
  const run = async (): Promise<Outcome> => {
    const program = typeof name === 'string' ? await loadProgram(name) : name;
    const status = await program(args, io);
    return { status, stdout: stdout.text, stderr: stderr.text };
  };
  const done = run();
  return {
    output: () => stdout.text,
    log: () => stderr.text,
    logs: (text) => {
      const ended = done.then(({ stderr }) => {
        if (!stderr.includes(text))
          throw new Error(`the program has ended without logging "${text}":\n${stderr}`);
      });
      return Promise.race([stderr.until(text), ended]);
    },
    stop: () => {
      controller.abort(new Error('signal terminated'));
      return done;
    },
    done,
  };
}

/** Runs a program until it ends. */
export const runProgram = (...parameters: Parameters<typeof startProgram>): Promise<Outcome> =>
  startProgram(...parameters).done;

/** A new directory that is removed after the test. */
export function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'argocd-programs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The messages in a log in JSON. */
export const messagesOf = (log: string): readonly string[] =>
  log
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => String((JSON.parse(line) as { msg: unknown }).msg));
