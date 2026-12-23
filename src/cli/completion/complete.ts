/** `argocd __complete`: what the completion scripts of zsh, fish and PowerShell ask while the user types. */
import { errorMessage } from '../../errors.ts';
import type { Cli } from '../cli.ts';
import { CommandError } from '../exit.ts';
import { type Command, findCommand, isAvailable, Node, namesOfCommands } from '../parser/command.ts';
import type { FlagSet, ParsedFlag } from '../parser/flags.ts';

/** What the shell shall do with the completions. */
const DIRECTIVES = {
  Default: 0,
  NoFileComp: 4,
  FilterFileExt: 8,
} as const;

interface Answer {
  /** Each with a description after a tab, if there is one. */
  readonly completions: readonly string[];
  readonly directive: keyof typeof DIRECTIVES;
  /** What was wrong with the arguments so far. */
  readonly error?: string;
}

const nothing: Answer = { completions: [], directive: 'Default' };

/** The command that gives completions, with or without descriptions. Its last argument is what the user is typing. */
const completeCommand = (use: string, hasDescriptions: boolean): Command => ({
  use,
  isHidden: true,
  takesRawArguments: true,
  run: async (cli, args) => {
    const word = args.at(-1);
    if (word === undefined) throw new CommandError('requires at least 1 arg(s), only received 0');
    const { completions, directive, error } = await complete(cli, args.slice(0, -1), word);
    if (error !== undefined) cli.printNote(`[Debug] [Error] ${error}`);
    const isShort = !hasDescriptions || !wantsDescriptions(cli);
    for (const completion of completions)
      cli.printLine((completion.split(isShort ? /[\t\n]/ : '\n', 1)[0] ?? '').trim());
    cli.printLine(`:${DIRECTIVES[directive]}`);
    cli.printNote(`Completion ended with directive: ShellCompDirective${directive}`);
  },
});

/** The hidden commands of the completion scripts. */
export const completeCommands = {
  withDescriptions: completeCommand('__complete [command-line]', true),
  withoutDescriptions: completeCommand('__completeNoDesc [command-line]', false),
};

function wantsDescriptions({ env, node }: Cli): boolean {
  const program = node.root.name.toUpperCase().replaceAll('-', '_');
  const setting = env[`${program}_COMPLETION_DESCRIPTIONS`] || env['COBRA_COMPLETION_DESCRIPTIONS'] || '';
  return !['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(setting);
}

async function complete(cli: Cli, before: readonly string[], word: string): Promise<Answer> {
  let found: Awaited<ReturnType<typeof findCommand>>;
  try {
    found = await findCommand(new Node(cli.node.root.command, cli.defaults), before);
  } catch {
    return { ...nothing, error: `unable to find a command for arguments: [${before.join(' ')}]` };
  }
  const { node } = found;
  const flags = node.flagSet();
  const typed = typedFlag(flags, found.args, word);
  const isAfterDashes = argumentCount(node, [...typed.args, '--']) > argumentCount(node, typed.args);
  try {
    flags.parse(typed.args);
  } catch (error) {
    const list = `[${typed.args.join(' ')}]`;
    return { ...nothing, error: `Error while parsing flags from args ${list}: ${errorMessage(error)}` };
  }
  if (typed.unknown !== undefined && !isAfterDashes)
    return {
      ...nothing,
      error: `Subcommand '${node.name}' does not support flag '${typed.unknown}'`,
    };
  if (flags.get('help')?.isSet) return { completions: [], directive: 'NoFileComp' };
  if (typed.flag !== undefined) {
    const { extensions } = typed.flag.flag;
    return extensions === undefined ? nothing : { completions: extensions, directive: 'FilterFileExt' };
  }
  if (typed.word.startsWith('-') && !typed.word.includes('=') && !isAfterDashes)
    return { completions: flagNames(node, typed.word), directive: 'NoFileComp' };
  return commandNames(cli, node, flags.args, typed.word);
}

/** How many arguments there are besides flags. Arguments after an error do not count. */
function argumentCount(node: Node, args: readonly string[]): number {
  const flags = node.flagSet();
  try {
    flags.parse(args);
  } catch {
    // The caller parses the arguments again and reports it.
  }
  return flags.args.length;
}

interface Typed {
  /** The flag whose value the user is typing. */
  readonly flag?: ParsedFlag;
  /** Name of a flag that does not exist. */
  readonly unknown?: string;
  /** The arguments before, without that flag. */
  readonly args: readonly string[];
  /** The part of the word that belongs to the value. */
  readonly word: string;
}

function typedFlag(flags: FlagSet, args: readonly string[], word: string): Typed {
  const plain: Typed = { args, word };
  const equals = word.indexOf('=');
  const hasEquals = word.startsWith('-') && equals >= 0;
  if (word.startsWith('-') && !hasEquals) return plain;
  const option = hasEquals ? word.slice(0, equals) : (args.at(-1) ?? '');
  if (!hasEquals && (!/^--.|^-[^-]/s.test(option) || option.includes('='))) return plain;
  // Several short flags can stand together: the last one has the value.
  const name = option.startsWith('--') ? option.slice(2) : option.slice(-1);
  const flag = name.length === 1 ? flags.byLetter(name) : flags.get(name);
  if (flag === undefined) return { ...plain, unknown: name };
  if (hasEquals) return { flag, args, word: word.slice(equals + 1) };
  return flag.flag.noValue === undefined ? { flag, args: args.slice(0, -1), word } : plain;
}

function flagNames(node: Node, word: string): string[] {
  const help = node.flagSet().get('help');
  const all = [...byName(node.inherited), ...byName([...node.own, ...(help ? [help] : [])])];
  const required = requiredNames(all, word);
  if (required.length > 0) return required;
  return all
    .filter(({ isSet, flag }) => !isSet || /Slice|Array|^stringTo/.test(flag.type.name))
    .flatMap((flag) => namesOf(flag, word));
}

const byName = (flags: readonly ParsedFlag[]): ParsedFlag[] =>
  [...flags].sort((a, b) => (a.name < b.name ? -1 : 1));

const requiredNames = (flags: readonly ParsedFlag[], word: string): string[] =>
  flags
    .filter(({ isSet, flag }) => flag.isRequired === true && !isSet)
    .flatMap((flag) => namesOf(flag, word));

function namesOf({ name, flag, isHidden }: ParsedFlag, word: string): string[] {
  if (isHidden) return [];
  const options = [`--${name}`, ...(flag.short === undefined ? [] : [`-${flag.short}`])];
  return options.filter((option) => option.startsWith(word)).map((option) => `${option}\t${flag.usage}`);
}

/** The commands below, and what the command itself knows about its arguments. */
async function commandNames(cli: Cli, node: Node, args: readonly string[], word: string): Promise<Answer> {
  const { command, local, inherited, own, children } = node;
  const canHaveCommand = args.length === 0 && !local.some(({ isSet }) => isSet);
  const available = canHaveCommand ? children : [];
  const required = requiredNames([...byName(inherited), ...byName(own)], word);
  const hasNames = available.some(isAvailable) || command.complete !== undefined;
  return {
    completions: [
      ...namesOfCommands(available, word),
      ...required,
      ...((await command.complete?.(cli, args, word)) ?? []),
    ],
    directive: hasNames ? 'NoFileComp' : 'Default',
  };
}
