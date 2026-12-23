/** Help and usage texts in the layout of `cobra` and `pflag`. */
import { quote } from '../../gotemplate/strconv.ts';
import { byteLength } from '../../gotemplate/text.ts';
import { type CommandSummary, helpFlag, isAvailable, type Node, nameOf } from './command.ts';
import { ParsedFlag } from './flags.ts';

/** What `--help` prints. */
export function helpText(node: Node): string {
  const { long, short = '' } = node.command;
  const about = (long ?? short).trimEnd();
  const canShowUsage = node.command.run !== undefined || node.children.length > 0;
  return (about === '' ? '' : `${about}\n\n`) + (canShowUsage ? usageText(node) : '');
}

/**
 * How to call a command: its arguments, commands and flags. `cobra` gives a command the flag `--help` only when it runs
 * the command, so not everybody who asks for this text sees the flag.
 */
export function usageText(node: Node, hasHelpFlag = true): string {
  const { aliases = [], example = '', run } = node.command;
  const visible = node.children.filter(isAvailable);
  const lines = ['Usage:'];
  const own = hasHelpFlag ? [...node.own, new ParsedFlag('help', helpFlag(node.name))] : node.own;
  const hasFlags = own.length + node.inherited.length > 0;
  if (run !== undefined) lines.push(`  ${usageLine(node, hasFlags)}`);
  if (visible.length > 0) lines.push(`  ${node.path} [command]`);
  if (aliases.length > 0) lines.push('', 'Aliases:', `  ${[node.name, ...aliases].join(', ')}`);
  if (example !== '') lines.push('', 'Examples:', example);
  if (visible.length > 0) lines.push('', 'Available Commands:', ...commandList(node.children));
  if (own.length > 0) lines.push('', 'Flags:', flagUsages(own));
  if (node.inherited.some((flag) => !flag.isHidden))
    lines.push('', 'Global Flags:', flagUsages(node.inherited));
  if (visible.length > 0)
    lines.push('', `Use "${node.path} [command] --help" for more information about a command.`);
  return `${lines.join('\n')}\n`;
}

function usageLine({ command, parent }: Node, hasFlags: boolean): string {
  const line = parent === undefined ? command.use : `${parent.path} ${command.use}`;
  return !hasFlags || command.hidesFlagsInUsage || line.includes('[flags]') ? line : `${line} [flags]`;
}

/** Shortest width of the column of names. */
const MIN_NAME_WIDTH = 11;

function commandList(children: readonly CommandSummary[]): string[] {
  // Only the commands that shells ask for completions are hidden, and those do not count.
  const names = children.filter(({ isHidden }) => isHidden !== true).map(nameOf);
  const width = Math.max(MIN_NAME_WIDTH, ...names.map((name) => name.length));
  return children.filter(isAvailable).map((child) => `  ${nameOf(child).padEnd(width)} ${child.short ?? ''}`);
}

/** One line per flag, sorted by name. */
function flagUsages(flags: readonly ParsedFlag[]): string {
  const sorted = flags.filter((flag) => !flag.isHidden).sort((a, b) => (a.name < b.name ? -1 : 1));
  const rows = sorted.map((flag) => [flagName(flag), flagUsage(flag)] as const);
  const width = Math.max(...rows.map(([name]) => byteLength(name)));
  return rows
    .map(([name, usage]) => {
      const indent = `\n${' '.repeat(width + 3)}`;
      return `${name.padEnd(width)}   ${usage.replaceAll('\n', indent)}`;
    })
    .join('\n')
    .trimEnd();
}

/** The names of types that differ from the ones that `pflag` uses inside. */
const TYPE_NAMES: Readonly<Record<string, string>> = {
  bool: '',
  float64: 'float',
  int64: 'int',
  stringSlice: 'strings',
};

function flagName({ name, flag }: ParsedFlag): string {
  const short = flag.short !== undefined && flag.shortDeprecated === undefined ? `-${flag.short}, ` : '    ';
  const type = /`([^`]*)`/.exec(flag.usage)?.[1] ?? TYPE_NAMES[flag.type.name] ?? flag.type.name;
  return `  ${short}--${name}${type === '' ? '' : ` ${type}`}${valueWithout(flag.type.name, flag.noValue)}`;
}

/** The value of a flag that is given without one, unless it is the usual one. */
function valueWithout(type: string, value: string | undefined): string {
  if (value === undefined || (type === 'bool' && value === 'true')) return '';
  return type === 'string' ? `[="${value}"]` : `[=${value}]`;
}

/** Defaults that are not worth showing. */
const ZERO: Readonly<Record<string, readonly string[]>> = {
  string: [''],
  bool: ['false'],
  duration: ['0s'],
  stringSlice: ['[]'],
  stringArray: ['[]'],
};

function flagUsage({ flag }: ParsedFlag): string {
  const usage = flag.usage.replace(/`([^`]*)`/, '$1');
  const { name } = flag.type;
  const value = flag.type.print(flag.default);
  if (flag.isSecret === true || (ZERO[name] ?? ['0', '', 'false']).includes(value)) return usage;
  return `${usage} (default ${name === 'string' ? quote(value) : value})`;
}
