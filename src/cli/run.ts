/** Runs one call of the command line client. */
import { errorMessage } from '../errors.ts';
import { Cli } from './cli.ts';
import { Defaults } from './defaults.ts';
import { CommandError, Exit, FatalError, GENERIC_ERROR } from './exit.ts';
import type { CliIo } from './io.ts';
import { CliLog } from './log.ts';
import {
  type Command,
  type FoundCommand,
  findCommand,
  Node,
  nameOf,
  UnknownCommand,
} from './parser/command.ts';
import { type FlagSet, HelpRequest } from './parser/flags.ts';
import { helpText, usageText } from './parser/help.ts';
import { rootCommand } from './root.ts';

/**
 * Runs the client with its arguments, without the name of the program, and returns the exit status. Everything it needs
 * comes from `io`; it does not end the process.
 */
export const runCli = (args: readonly string[], io: CliIo, name?: string): Promise<number> =>
  runCommand({
    root: (defaults) => rootCommand(defaults, name),
    args,
    io,
    fallback: runPlugin,
    commandErrors: name === undefined ? 'stdout' : 'stderr',
  });

/** Runs a program `argocd-NAME`. Its flags are not read here, so the log has its default settings. */
async function runPlugin(args: readonly string[], io: CliIo, log: CliLog): Promise<boolean> {
  const plugin = await import('./plugin.ts');
  return plugin.runPlugin(args, io, log);
}

/** Looks for something else to run when there is no such command. False when it finds nothing. */
type Fallback = (args: readonly string[], io: CliIo, log: CliLog) => Promise<boolean>;

/** What {@link runCommand} runs. */
export interface Program {
  readonly root: (defaults: Defaults) => Command;
  /** The arguments without the name of the program. */
  readonly args: readonly string[];
  readonly io: CliIo;
  readonly fallback?: Fallback;
  /** Shows how to call the program when the arguments are wrong. */
  readonly showsUsage?: boolean;
  /** The embedded client follows Argo CD's output convention. The executable keeps stdout for results. */
  readonly commandErrors?: 'stdout' | 'stderr';
}

/** Runs one call of any program with commands and flags, and returns the exit status. */
export async function runCommand(program: Program): Promise<number> {
  const { root, args, io, fallback, showsUsage = false } = program;
  const log = new CliLog({
    write: (line) => io.stderr.write(line),
    env: io.env,
    isTerminal: io.isErrorTerminal,
  });
  let run: Run | undefined;
  try {
    const defaults = new Defaults(io.env);
    run = new Run({ root: new Node(root(defaults), defaults), args, io, log, defaults, fallback });
    await run.execute();
    return 0;
  } catch (error) {
    if (error instanceof Exit) return error.status;
    if (error instanceof CommandError) {
      const { message, cause } = error;
      const isUnknown = cause instanceof UnknownCommand;
      if (showsUsage && run !== undefined)
        io.stderr.write(`Error: ${message}\n${isUnknown ? '' : `${usageText(run.node)}\n`}`);
      const stream = program.commandErrors ?? 'stdout';
      io[stream].write(`Error: ${showsUsage && isUnknown ? cause.message : message}\n`);
      return 1;
    }
    log.fatal(errorMessage(error));
    return error instanceof FatalError ? error.status : GENERIC_ERROR;
  }
}

interface RunOptions {
  readonly root: Node;
  readonly args: readonly string[];
  readonly io: CliIo;
  readonly log: CliLog;
  readonly defaults: Defaults;
  readonly fallback: Fallback | undefined;
}

class Run {
  /** The command that was found so far. */
  node: Node;
  readonly #root: Node;
  readonly #args: readonly string[];
  readonly #io: CliIo;
  readonly #log: CliLog;
  readonly #defaults: Defaults;
  readonly #fallback: Fallback | undefined;

  constructor({ root, args, io, log, defaults, fallback }: RunOptions) {
    this.node = root;
    this.#root = root;
    this.#args = args;
    this.#io = io;
    this.#log = log;
    this.#defaults = defaults;
    this.#fallback = fallback;
  }

  async execute(): Promise<void> {
    let found: FoundCommand;
    try {
      found = await findCommand(this.#root, this.#args);
    } catch (error) {
      if (!(error instanceof UnknownCommand)) throw error;
      if (await this.#fallback?.(this.#args, this.#io, this.#log)) return;
      throw new CommandError(`${error.message}\nRun '${this.#root.name} --help' for usage.`, {
        cause: error,
      });
    }
    await this.#runCommand(found);
  }

  async #runCommand({ node, args }: FoundCommand): Promise<void> {
    this.node = node;
    const { command } = node;
    if (command.deprecated !== undefined)
      this.#warn(`Command "${nameOf(command)}" is deprecated, ${command.deprecated}`);
    const flags = node.flagSet();
    if (command.takesRawArguments === true) flags.args.push(...args);
    else if (!this.#parse(node, flags, args)) return;
    const cli = new Cli({ io: this.#io, log: this.#log, defaults: this.#defaults, node, flags });
    this.#setLog(flags);
    checkRequired(flags);
    const onSignal = (): void =>
      this.#log.info(`got ${errorMessage(cli.signal.reason)}, attempting graceful shutdown`);
    cli.signal.addEventListener('abort', onSignal, { once: true });
    try {
      if (command.run === undefined) cli.showHelp();
      else await command.run(cli, flags.args);
    } finally {
      cli.signal.removeEventListener('abort', onSignal);
      await cli.close();
    }
  }

  /** Reads the flags. False when the user wants to see the help. */
  #parse(node: Node, flags: FlagSet, args: readonly string[]): boolean {
    let isHelp = false;
    try {
      flags.parse(args);
      isHelp = flags.get('help')?.value === true;
    } catch (error) {
      if (!(error instanceof HelpRequest)) {
        // Wrong log settings before the wrong flag are reported first.
        this.#setLog(flags);
        throw new CommandError(errorMessage(error), { cause: error });
      }
      isHelp = true;
    }
    for (const warning of flags.warnings) this.#warn(warning);
    if (isHelp) this.#io.stdout.write(helpText(node));
    return !isHelp;
  }

  /** Programs without these flags log in the default format, too. */
  #setLog(flags: FlagSet): void {
    this.#log.setFormat(String(flags.get('logformat')?.value ?? ''));
    this.#log.setLevel(String(flags.get('loglevel')?.value ?? ''));
  }

  #warn(text: string): void {
    this.#io.stderr.write(`${text}\n`);
  }
}

function checkRequired(flags: FlagSet): void {
  const missing = flags
    .list()
    .filter(({ flag, isSet }) => flag.isRequired === true && !isSet)
    .map(({ name }) => name);
  if (missing.length > 0) throw new CommandError(`required flag(s) "${missing.join('", "')}" not set`);
}
