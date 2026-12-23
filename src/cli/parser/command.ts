/** Commands with the structure and the rules of Go's `cobra`. */
import { ArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { compareStrings } from '../../json/index.ts';
import type { Cli } from '../cli.ts';
import type { Defaults } from '../defaults.ts';
import { bool, FlagSet, type Flags, type FlagValues, ParsedFlag } from './flags.ts';

/** Definitions of flags; a function when their defaults depend on the environment. */
export type FlagSource<F extends Flags> = F | ((defaults: Defaults) => F);

/** What a list of commands shows; enough to find a command without loading its code. */
export interface CommandSummary {
  /** Name, followed by the arguments: `get APPNAME`. */
  readonly use: string;
  readonly aliases?: readonly string[];
  readonly short?: string;
  readonly isHidden?: boolean;
  /** What to do instead. A deprecated command still works, with a warning, and is hidden. */
  readonly deprecated?: string;
}

/** A command whose code is loaded once it is needed. */
export interface LazyCommand extends CommandSummary {
  readonly load: () => Promise<Command>;
}

/** A command. Make it with {@link command}, which knows the types of the flags. */
export interface Command extends CommandSummary {
  readonly long?: string;
  readonly example?: string;
  /** Flags of this command only. */
  readonly flags?: FlagSource<Flags>;
  /** Flags of this command and all commands below it. */
  readonly persistentFlags?: FlagSource<Flags>;
  readonly commands?: readonly (Command | LazyCommand)[];
  /** The usage does not say `[flags]`. */
  readonly hidesFlagsInUsage?: boolean;
  /** Everything after the name goes to the command, also flags. */
  readonly takesRawArguments?: boolean;
  /** What a shell offers as the next argument, given those before and what the user has typed. */
  readonly complete?: (cli: Cli, args: readonly string[], word: string) => string[] | Promise<string[]>;
  readonly run?: (cli: Cli, args: string[]) => Promise<void> | void;
}

/** {@link Command} with a function that gets the values of its flags. */
export interface CommandDefinition<F extends Flags> extends Omit<Command, 'flags' | 'run'> {
  readonly flags: FlagSource<F>;
  /** Runs the command. An error that it throws ends the program with status 20. */
  readonly run: (cli: Cli, args: string[], flags: FlagValues<F>) => Promise<void> | void;
}

/** Makes a command that has flags. */
export function command<F extends Flags>(definition: CommandDefinition<F>): Command {
  const { flags, run } = definition;
  return { ...definition, run: (cli, args) => run(cli, args, cli.valuesOf(flags)) };
}

/** Makes a command that only has other commands. Without one of them it shows its help and fails. */
export function group(definition: Omit<Command, 'run'>): Command {
  return { ...definition, run: (cli) => cli.exitWithHelp() };
}

/** The name of a command. */
export const nameOf = ({ use }: CommandSummary): string => use.split(' ', 1)[0] ?? '';

/** True for a command that lists of commands show. */
export const isAvailable = (item: CommandSummary): boolean =>
  item.isHidden !== true && item.deprecated === undefined;

/** The names that start with `word`, each with its description after a tab. */
export const namesOfCommands = (commands: readonly CommandSummary[], word: string): string[] =>
  commands
    .filter((item) => isAvailable(item) && nameOf(item).startsWith(word))
    .map((item) => `${nameOf(item)}\t${item.short ?? ''}`);

const without = (flags: readonly ParsedFlag[], others: readonly ParsedFlag[]): ParsedFlag[] =>
  flags.filter(({ name }) => others.every((other) => other.name !== name));

/** A command at its place in the tree, with the flags that it has there. */
export class Node {
  readonly command: Command;
  readonly parent: Node | undefined;
  readonly #defaults: Defaults;
  /** Flags that the commands above pass on. */
  readonly inherited: ParsedFlag[];
  /** Flags of the command itself. */
  readonly own: ParsedFlag[];
  /** Those of {@link Node.own} that commands below do not have. */
  readonly local: ParsedFlag[];
  /** Flags that commands below this one have, too. A flag of the command alone does not hide those from above. */
  readonly #passedOn: ParsedFlag[];
  readonly #children: readonly (Command | LazyCommand)[];

  constructor(command: Command, defaults: Defaults, parent?: Node) {
    this.command = command;
    this.parent = parent;
    this.#defaults = defaults;
    const persistent = this.#parsed(command.persistentFlags);
    const fromAbove = parent === undefined ? [] : parent.#passedOn;
    const flags = this.#parsed(command.flags);
    this.local = without(flags, persistent);
    this.own = [...flags, ...without(persistent, flags)];
    this.inherited = without(fromAbove, this.own);
    this.#passedOn = [...persistent, ...without(fromAbove, persistent)];
    this.#children = [...(command.commands ?? [])].sort((a, b) => compareStrings(nameOf(a), nameOf(b)));
  }

  #parsed(source: FlagSource<Flags> = {}): ParsedFlag[] {
    const flags = typeof source === 'function' ? source(this.#defaults) : source;
    return Object.entries(flags).map(([name, flag]) => new ParsedFlag(name, flag));
  }

  /** The command that all others are below. */
  get root(): Node {
    return this.parent === undefined ? this : this.parent.root;
  }

  get name(): string {
    return nameOf(this.command);
  }

  /** The names from the root to this command. */
  get path(): string {
    return this.parent === undefined ? this.name : `${this.parent.path} ${this.name}`;
  }

  /** The commands below, sorted by name. */
  get children(): readonly CommandSummary[] {
    return this.#children;
  }

  /** Finds a command below by name or alias, and loads it. */
  async child(name: string): Promise<Node | undefined> {
    const found = this.#children.find((item) => nameOf(item) === name || item.aliases?.includes(name));
    if (found === undefined) return undefined;
    return new Node('load' in found ? await found.load() : found, this.#defaults, this);
  }

  /** All flags; `--help` is only there once the command has been chosen. */
  flagSet(withHelp = true): FlagSet {
    const set = new FlagSet();
    for (const flag of [...this.own, ...this.inherited]) set.add(flag);
    if (withHelp) set.add(new ParsedFlag('help', helpFlag(this.name)));
    return set;
  }
}

/** The flag that every command has. */
export const helpFlag = (name: string) => bool({ short: 'h', usage: `help for ${name}` });

/** A command and the arguments for it, without the names of commands. */
export interface FoundCommand {
  node: Node;
  args: string[];
}

/** Goes down the tree as far as the arguments name commands. Throws for an unknown command below the root. */
export async function findCommand(root: Node, args: readonly string[]): Promise<FoundCommand> {
  let node = root;
  let left = [...args];
  for (;;) {
    const flags = node.flagSet(false);
    const name = withoutFlags(left, flags)[0];
    const child = name === undefined ? undefined : await node.child(name);
    if (child === undefined) {
      if (node === root && name !== undefined && node.children.length > 0)
        throw new UnknownCommand(name, root);
      return { node, args: left };
    }
    left = withoutName(left, flags, name ?? '');
    node = child;
  }
}

/** Thrown when the first argument is no command; it may be a plugin. */
export class UnknownCommand extends ArgoError {
  constructor(name: string, root: Node) {
    super(
      'INVALID_ARGUMENT',
      `unknown command ${quote(name)} for ${quote(root.path)}${suggestions(name, root)}`,
    );
  }
}

/** True for an argument that is a flag whose value is the next argument. */
function takesNext(arg: string, flags: FlagSet): boolean {
  if (!arg.startsWith('-') || arg.includes('=')) return false;
  if (arg.startsWith('--')) return flags.get(arg.slice(2))?.flag.noValue === undefined;
  return arg.length === 2 && flags.byLetter(arg.slice(1))?.flag.noValue === undefined;
}

function withoutFlags(args: readonly string[], flags: FlagSet): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') break;
    if (takesNext(arg, flags)) {
      // Quirk of cobra: when the value is the last argument, the rest does not matter.
      if (args.length - i <= 2) break;
      i++;
    } else if (arg !== '' && !arg.startsWith('-')) found.push(arg);
  }
  return found;
}

function withoutName(args: readonly string[], flags: FlagSet, name: string): string[] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') break;
    if (takesNext(arg, flags)) i++;
    else if (arg === name) return args.toSpliced(i, 1);
  }
  return [...args];
}

/** Names of commands that are at most this many edits away are suggested. */
const MAX_DISTANCE = 2;

function suggestions(name: string, root: Node): string {
  const typed = name.toLowerCase();
  const similar = root.children
    .filter(isAvailable)
    .map(nameOf)
    // Quirk of cobra: `help` does not count as a command here.
    .filter((other) => other !== 'help')
    .filter((other) => distance(typed, other.toLowerCase()) <= MAX_DISTANCE || other.startsWith(typed));
  if (similar.length === 0) return '';
  return `\n\nDid you mean this?\n${similar.map((other) => `\t${other}\n`).join('')}`;
}

/** The number of characters to add, remove or replace to turn one text into the other. */
function distance(from: string, to: string): number {
  if (Math.abs(from.length - to.length) > MAX_DISTANCE) return Number.POSITIVE_INFINITY;
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i++) {
    const next = [i];
    for (let j = 1; j <= to.length; j++) {
      const isSame = from[i - 1] === to[j - 1];
      const around = Math.min(row[j] ?? 0, next[j - 1] ?? 0, row[j - 1] ?? 0);
      next.push(isSame ? (row[j - 1] ?? 0) : around + 1);
    }
    row = next;
  }
  return row[to.length] ?? 0;
}
