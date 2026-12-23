/** Other programs that run at the terminal of the user: plugins, the editor, `diff`. */
import { type ChildProcess, type StdioOptions, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { ArgoError } from '../errors.ts';
import { pathError } from '../files.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { CliIo } from './io.ts';

/** How a program has ended. */
export interface ProgramEnd {
  /** Its exit status; 255 when a signal has ended it. */
  readonly status: number;
  /** `exit status 1` or `signal: killed`. */
  readonly reason: string;
}

const SIGNAL_NAMES: Partial<Record<NodeJS.Signals, string>> = {
  SIGHUP: 'hangup',
  SIGINT: 'interrupt',
  SIGKILL: 'killed',
  SIGPIPE: 'broken pipe',
  SIGQUIT: 'quit',
  SIGSEGV: 'segmentation fault',
  SIGTERM: 'terminated',
};

/** Settings of {@link runProgram}. */
export interface ProgramOptions {
  /** Whether the program can read from standard input; true by default. */
  readonly hasInput?: boolean;
}

/** Runs a program with its arguments, without a shell. It reads and writes where this command does. */
export function runProgram(
  file: string,
  args: readonly string[],
  io: CliIo,
  { hasInput = true }: ProgramOptions = {},
): Promise<ProgramEnd> {
  return new Promise((resolve, reject) => {
    const [stdin, ...outputs] = stdioOf(io);
    const stdio: StdioOptions = [hasInput ? stdin : 'ignore', ...outputs];
    const child = spawn(file, args, { cwd: io.cwd, env: io.env, stdio, signal: io.signal });
    connect(child, io);
    child.once('error', (error) => reject(startError(file, error)));
    child.once('close', (status, signal) => {
      if (status !== null) resolve({ status, reason: `exit status ${status}` });
      else {
        const name =
          signal === null ? 'unknown' : (SIGNAL_NAMES[signal] ?? `signal ${constants.signals[signal]}`);
        resolve({ status: 255, reason: `signal: ${name}` });
      }
    });
  });
}

function startError(file: string, error: Error): ArgoError {
  const code = 'code' in error ? error.code : '';
  const options = { cause: error };
  if (code === 'ENOENT' && !file.includes('/'))
    return new ArgoError('NOT_FOUND', `exec: ${quote(file)}: executable file not found in $PATH`, options);
  return pathError('fork/exec', file, error);
}

/** The program gets the terminal itself, so that editors work. Only tests have other streams. */
const stdioOf = ({
  stdin,
  stdout,
  stderr,
}: CliIo): ['inherit' | 'pipe', 'inherit' | 'pipe', 'inherit' | 'pipe'] => [
  stdin === process.stdin ? 'inherit' : 'pipe',
  stdout === process.stdout ? 'inherit' : 'pipe',
  stderr === process.stderr ? 'inherit' : 'pipe',
];

function connect(child: ChildProcess, io: CliIo): void {
  if (child.stdin !== null) {
    // A program may end without reading everything.
    child.stdin.on('error', () => {});
    io.stdin.pipe(child.stdin);
  }
  child.stdout?.pipe(io.stdout, { end: false });
  child.stderr?.pipe(io.stderr, { end: false });
}
