/** Runs the external tools (`git`, `helm`, `kustomize`, `gpg`, plugins): no shell, a time limit, and no secrets in errors. */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { formatDuration } from '../duration.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { ArgoError, type ArgoErrorCode } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Largest output of a command that is kept; a command that writes more is stopped. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** Removes secrets from a text. */
export type Redactor = (text: string) => string;

/** A redactor that replaces each of the given secrets with `******`. */
export function redactSecrets(secrets: readonly (string | undefined)[]): Redactor {
  const present = secrets.filter((secret): secret is string => !!secret);
  return (text) => present.reduce((result, secret) => result.replaceAll(secret, '******'), text);
}

/** How long commands may run. */
export interface ExecTimeouts {
  /** After this time the command gets SIGTERM; 0 means no limit. */
  timeoutMs: number;
  /** Time between SIGTERM and SIGKILL. */
  graceMs: number;
}

/** The limits from `ARGOCD_EXEC_TIMEOUT` (90s) and `ARGOCD_EXEC_FATAL_TIMEOUT` (10s). */
export const execTimeouts = (env: Environment = process.env): ExecTimeouts => ({
  timeoutMs: new EnvironmentReader(env).duration('ARGOCD_EXEC_TIMEOUT', 90_000),
  graceMs: new EnvironmentReader(env).duration('ARGOCD_EXEC_FATAL_TIMEOUT', 10_000, 1),
});

/** Options of {@link runCommand}. */
export interface CommandOptions extends Partial<ExecTimeouts> {
  /** Working directory. */
  cwd?: string;
  /** The complete environment of the command; the own environment when it is left out. */
  env?: Environment;
  /** Text for standard input. */
  input?: string;
  /** Applied to everything that goes into errors and logs. */
  redact?: Redactor;
  /** Appends standard error to the returned output. */
  captureStderr?: boolean;
  /** The command line for errors and logs, when it should not be the real one. */
  displayArgs?: string;
  /** Error code of a failed command; `INTERNAL` by default. */
  errorCode?: ArgoErrorCode;
  logger?: Logger;
  signal?: AbortSignal | undefined;
}

/** A command that could not be started, failed, or took too long. */
export class CommandError extends ArgoError {
  /** What the command wrote to standard output before it failed. */
  readonly output: string;
  /** What the command wrote to standard error, without secrets. */
  readonly stderr: string;
  /** Why it failed, for example `exit status 1`. */
  readonly reason: string;

  constructor(code: ArgoErrorCode, command: string, reason: string, output: string, stderr: string) {
    super(code, `\`${command}\` failed ${reason}${stderr ? `: ${stderr}` : ''}`);
    this.name = 'CommandError';
    this.output = output;
    this.stderr = stderr;
    this.reason = reason;
  }
}

/**
 * Runs a command and returns its output without the last line break. Throws a {@link CommandError} when it fails.
 * After the time limit or an abort the command and its children are asked to stop, and killed if they do not.
 */
export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<string> {
  const { redact = (text: string) => text, errorCode = 'INTERNAL', logger = silentLogger, signal } = options;
  const limits = { ...execTimeouts(), ...options };
  const display = redact(options.displayArgs ?? [command, ...args].join(' '));
  if (signal?.aborted) throw new CommandError('ABORTED', display, 'context canceled', '', '');
  logger.info(display, options.cwd === undefined ? {} : { dir: options.cwd });

  const child = spawn(command, args, {
    // An own process group, so that the helpers a command starts can be stopped together with it.
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
  });
  const ending = await waitFor(child, options.input, limits, signal);
  const stderr = redact(ending.stderr.trim());
  const output = (options.captureStderr ? ending.stdout + ending.stderr : ending.stdout).replace(/\n$/, '');
  if (ending.failure === undefined) return output;
  const error = ending.failure;
  logger.error(`\`${display}\` failed ${error.reason}`);
  if (error.isStart) throw new ArgoError(errorCode, startErrorText(command, options.cwd, error.reason));
  throw new CommandError(
    error.code ?? errorCode,
    display,
    redact(error.reason),
    output,
    error.code ? '' : stderr,
  );
}

interface Failure {
  reason: string;
  /** Set when the failure is not the command's own. */
  code?: ArgoErrorCode;
  isStart?: boolean;
}

interface Ending {
  stdout: string;
  stderr: string;
  failure: Failure | undefined;
}

function waitFor(
  child: ChildProcess,
  input: string | undefined,
  limits: ExecTimeouts,
  signal: AbortSignal | undefined,
): Promise<Ending> {
  return new Promise((resolve) => {
    let failure: Failure | undefined;
    let timer: NodeJS.Timeout | undefined;
    const stdout = collect(child.stdout, () => stop({ reason: 'too much output', code: 'INTERNAL' }));
    const stderr = collect(child.stderr, () => stop({ reason: 'too much output', code: 'INTERNAL' }));

    const stop = (reason: Failure): void => {
      if (failure) return;
      failure = reason;
      killGroup(child, 'SIGTERM');
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (failure?.code === 'TIMEOUT') {
          failure.reason = `fatal timeout after ${formatDuration(limits.timeoutMs + limits.graceMs)}`;
        }
        killGroup(child, 'SIGKILL');
        // A process that left the group can still hold the pipes open.
        timer = setTimeout(closePipes, 1000);
      }, limits.graceMs);
    };
    const closePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const onAbort = (): void => stop({ reason: 'context canceled', code: 'ABORTED' });
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ stdout: stdout(), stderr: stderr(), failure });
    };

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      failure = { reason: error.code ?? error.message, isStart: true };
      finish();
    });
    child.once('exit', (code, exitSignal) => {
      if (code !== 0) failure ??= { reason: code === null ? signalText(exitSignal) : `exit status ${code}` };
      // Background processes of the command may keep the pipes open: do not wait for them forever.
      clearTimeout(timer);
      timer = setTimeout(() => {
        killGroup(child, 'SIGKILL');
        closePipes();
      }, limits.graceMs);
    });
    child.once('close', () => {
      if (child.pid !== undefined) finish();
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (limits.timeoutMs > 0) {
      const reason = `timeout after ${formatDuration(limits.timeoutMs)}`;
      timer = setTimeout(() => stop({ reason, code: 'TIMEOUT' }), limits.timeoutMs);
    }
    // The command may end without reading its input.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function collect(stream: NodeJS.ReadableStream | null, onOverflow: () => void): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on('error', () => {});
  stream?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_OUTPUT_BYTES) onOverflow();
    else chunks.push(chunk);
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is gone already.
  }
}

const signalText = (signal: NodeJS.Signals | null): string => {
  const names: Record<string, string> = { SIGKILL: 'killed', SIGTERM: 'terminated', SIGINT: 'interrupt' };
  return `signal: ${names[signal ?? ''] ?? signal}`;
};

const startErrorText = (command: string, cwd: string | undefined, reason: string): string => {
  if (cwd !== undefined && !existsSync(cwd)) return `chdir ${cwd}: no such file or directory`;
  if (reason === 'ENOENT') return `exec: "${command}": executable file not found in $PATH`;
  if (reason === 'EACCES') return `exec: "${command}": permission denied`;
  return `exec: "${command}": ${reason}`;
};
