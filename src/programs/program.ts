/** What the server programs have in common: flags with defaults from the environment, a log, and an orderly end. */
import { orAborted, sleep } from '../async.ts';
import type { Cli } from '../cli/cli.ts';
import { programCompletion } from '../cli/completion/program.ts';
import type { CliIo } from '../cli/io.ts';
import type { Command, LazyCommand } from '../cli/parser/command.ts';
import type { Flags, FlagValues } from '../cli/parser/flags.ts';
import { runCommand } from '../cli/run.ts';
import { EnvironmentReader } from '../env.ts';
import type { LogFields } from '../log.ts';
import { SERVER_VERSION } from '../version.ts';

/** Runs a program with its arguments and returns the exit status. */
export type ProgramRunner = (args: readonly string[], io: CliIo) => Promise<number>;

/** A command of a server program. */
export interface ServerCommand<F extends Flags> {
  readonly name: string;
  readonly short?: string;
  readonly long?: string;
  readonly example?: string;
  /** Makes the flags, whose defaults come from the environment. */
  readonly flags: (read: EnvironmentReader) => F;
  /** Flags that the commands below have, too. */
  readonly persistentFlags?: Flags;
  readonly commands?: readonly (Command | LazyCommand)[];
  readonly run: (cli: Cli, flags: FlagValues<F>) => Promise<void> | void;
}

/** A service that can end by itself. */
export interface RunningService {
  /** Rejects when the service cannot go on. */
  readonly done: Promise<void>;
}

/** A command that works until the program is told to stop. */
export interface ServiceCommand<F extends Flags> extends Omit<ServerCommand<F>, 'run'> {
  /** Starts everything. What has to be closed at the end goes to `cli.use`; the last part is closed first. */
  readonly start: (cli: Cli, flags: FlagValues<F>) => Promise<RunningService | undefined>;
}

/** Makes a command. Like the original, it ignores all arguments that are not flags. */
export function serverCommand<F extends Flags>(definition: ServerCommand<F>): Command {
  const { name, flags, run, ...rest } = definition;
  return {
    ...rest,
    use: name,
    flags: ({ env }) => flags(new EnvironmentReader(env)),
    // Now that the log is ready, the flags are made once more to warn about variables that are not valid.
    run: (cli) => run(cli, cli.flags.values(flags(new EnvironmentReader(cli.env, cli.log)))),
  };
}

/** Like the original, a program without other commands does not mention these, but knows them. */
const COMPLETION: readonly (string | undefined)[] = ['completion', '__complete', '__completeNoDesc'];

/** Makes a program of a command. Wrong arguments make it show its usage, unless `showsUsage` is false. */
export const program =
  (command: Command, showsUsage = true): ProgramRunner =>
  (args, io) => {
    const isCompletion = command.commands === undefined && COMPLETION.includes(args[0]);
    const root = isCompletion ? { ...command, commands: programCompletion(command.use) } : command;
    return runCommand({ root: () => root, args, io, showsUsage });
  };

/** Writes the first line of the log. */
export const logStart = (cli: Cli, component: string, fields: LogFields = {}): void =>
  cli.log.info(`${component} is starting`, { version: SERVER_VERSION, ...fields });

/** Makes a command that runs until a signal stops it. */
export const serviceCommand = <F extends Flags>({ start, ...definition }: ServiceCommand<F>): Command =>
  serverCommand({ ...definition, run: (cli, flags) => runService(cli, () => start(cli, flags)) });

/** How long to wait for a start that does not notice the end. */
const LATE_START_MS = 1000;

/** A start that was stopped may go on until it opens something, which has to be closed as well. */
async function closeLate(cli: Cli, starting: Promise<unknown>): Promise<void> {
  const timer = new AbortController();
  const ends = [starting, sleep(LATE_START_MS, timer.signal)];
  await Promise.race(ends.map((end) => end.catch(() => undefined)));
  timer.abort();
  await cli.close();
}

/** Starts a service and closes it after a signal, also when the signal comes before the service has started. */
async function runService(cli: Cli, start: () => Promise<RunningService | undefined>): Promise<void> {
  const starting = start();
  try {
    const service = await orAborted(starting, cli.signal);
    await orAborted(service?.done ?? new Promise<never>(() => undefined), cli.signal);
  } catch (error) {
    if (!cli.signal.aborted) throw error;
  }
  await cli.close();
  await closeLate(cli, starting);
  cli.log.info('clean shutdown');
}
