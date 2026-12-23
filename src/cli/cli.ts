/** What a running command works with: its flags, the terminal, the log and the API server. */

import { isAbsolute, join } from 'node:path';
import type { Environment } from '../env.ts';
import { readUserFile } from '../files.ts';
import { alignColumns, type TableOptions } from '../table.ts';
import type { ApiClient, ClientSettings } from './client.ts';
import type { Defaults } from './defaults.ts';
import { Exit, FatalError } from './exit.ts';
import { type GlobalOptions, globalFlags } from './global-flags.ts';
import type { CliIo } from './io.ts';
import type { CliLog } from './log.ts';
import type { Node } from './parser/command.ts';
import type { FlagSet, Flags, FlagValues } from './parser/flags.ts';
import { helpText } from './parser/help.ts';
import { Prompter } from './prompt.ts';

/** Everything that belongs to one call of a command. */
export interface CliContext {
  readonly io: CliIo;
  readonly log: CliLog;
  readonly defaults: Defaults;
  readonly node: Node;
  readonly flags: FlagSet;
}

/** One call of a command. */
export class Cli {
  readonly io: CliIo;
  readonly log: CliLog;
  readonly defaults: Defaults;
  /** The command that runs. */
  readonly node: Node;
  /** All flags of the command. */
  readonly flags: FlagSet;
  readonly prompt: Prompter;
  #options: GlobalOptions | undefined;
  readonly #resources: (AsyncDisposable | Disposable)[] = [];

  constructor(context: CliContext) {
    this.io = context.io;
    this.log = context.log;
    this.defaults = context.defaults;
    this.node = context.node;
    this.flags = context.flags;
    this.prompt = new Prompter(context.io);
  }

  /** The flags that every command of the client has. */
  get options(): GlobalOptions {
    this.#options ??= this.valuesOf(globalFlags);
    return this.#options;
  }

  get env(): Environment {
    return this.io.env;
  }

  /** Reads a file that the user names. */
  readFile(path: string): Promise<string> {
    return readUserFile(path, this.io.cwd);
  }

  /** Aborted when the program shall end. */
  get signal(): AbortSignal {
    return this.io.signal;
  }

  /** The values of flags that this command or one above it has. */
  valuesOf<F extends Flags>(flags: F | ((defaults: Defaults) => F)): FlagValues<F> {
    return this.flags.values(typeof flags === 'function' ? flags(this.defaults) : flags);
  }

  /** True when the command line has the flag. */
  isSet(name: string): boolean {
    return this.flags.get(name)?.isSet ?? false;
  }

  /** Writes to standard output. */
  print(text: string): void {
    this.io.stdout.write(text);
  }

  /** Writes a line to standard output. */
  printLine(text = ''): void {
    this.print(`${text}\n`);
  }

  /** Writes a line to standard error, as `cobra` does for its commands. */
  printNote(text: string): void {
    this.io.stderr.write(`${text}\n`);
  }

  /** Writes a table whose cells are separated by tabs. */
  printTable(rows: readonly string[], options?: TableOptions): void {
    this.print(alignColumns(rows.map((row) => `${row}\n`).join(''), options));
  }

  /** Prints the help of the command. */
  showHelp(): void {
    this.print(helpText(this.node));
  }

  /** Shows the help of the command and ends the program. */
  exitWithHelp(status = 1): never {
    this.showHelp();
    throw new Exit(status);
  }

  /** Ends the program without a message. */
  exit(status: number): never {
    throw new Exit(status);
  }

  /** Ends the program with a message in the log. */
  fatal(message: string, status = 1): never {
    throw new FatalError(message, status);
  }

  /** An absolute path for one that the user has given. */
  path(path: string): string {
    return isAbsolute(path) ? path : join(this.io.cwd, path);
  }

  /** Connects to the API server that the flags and the local configuration name. Closed at the end of the command. */
  async connect(settings: Partial<ClientSettings> = {}): Promise<ApiClient> {
    const { connect } = await import('./client.ts');
    return this.use(await connect(this, settings));
  }

  /** Closes something at the end of the command. */
  use<T extends AsyncDisposable | Disposable>(resource: T): T {
    this.#resources.push(resource);
    return resource;
  }

  /** Asks a yes-or-no question if the user wants to be asked; otherwise the answer is yes. */
  async confirm(question: string): Promise<boolean> {
    return !this.options['prompts-enabled'] || (await this.prompt.confirm(question));
  }

  /**
   * Asks before one of `count` changes, by default if the user wants to be asked. The answer can also be meant for all of the
   * changes.
   */
  async confirmEach(
    questions: { one: string; many: string },
    count: number,
    mustAsk = this.options['prompts-enabled'],
  ): Promise<{ isConfirmed: boolean; isForAll: boolean }> {
    if (!mustAsk || count === 0) return { isConfirmed: true, isForAll: true };
    if (count === 1) return { isConfirmed: await this.prompt.confirm(questions.one), isForAll: false };
    const answer = await this.prompt.choice(questions.many, 'yes', 'no', 'all');
    return { isConfirmed: answer !== 'n', isForAll: answer === 'a' };
  }

  /** Closes what the command has opened, the last one first. */
  async close(): Promise<void> {
    const errors: unknown[] = [];
    for (const resource of this.#resources.splice(0).reverse())
      try {
        if (Symbol.asyncDispose in resource) await resource[Symbol.asyncDispose]();
        else resource[Symbol.dispose]();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors);
  }
}
