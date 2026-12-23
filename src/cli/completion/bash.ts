/** The completion script for bash: one function per command, with its commands and flags. */
import { isAvailable, type Node, nameOf } from '../parser/command.ts';
import type { ParsedFlag } from '../parser/flags.ts';
import { BASH_END, BASH_START } from './bash-script.ts';

/** Writes the script for a command and everything below it. */
export async function bashCompletion(root: Node): Promise<string> {
  return `${BASH_START}${await functionsFor(root)}${BASH_END}`;
}

/** The functions of the commands below come first. */
async function functionsFor(node: Node): Promise<string> {
  const isRoot = node.parent === undefined;
  // The original does not know its own command `help` here.
  const available = node.children.filter((item) => isAvailable(item) && !(isRoot && nameOf(item) === 'help'));
  let below = '';
  for (const summary of available) {
    const child = await node.child(nameOf(summary));
    if (child !== undefined) below += await functionsFor(child);
  }
  const name = node.path.replaceAll(' ', '_');
  const hasFunction = node.command.complete !== undefined;
  return `${below}_${name}${isRoot ? '_root_command' : ''}()
{
    last_command="${name}"

    command_aliases=()

    commands=()
${available.map(commandLines).join('')}
    flags=()
    two_word_flags=()
    local_nonpersistent_flags=()
    flags_with_completion=()
    flags_completion=()

${flagLines(node)}
    must_have_one_flag=()
${byName(node.own).map(requiredLines).join('')}    must_have_one_noun=()
${hasFunction ? '    has_completion_function=1\n' : ''}    noun_aliases=()
}

`;
}

function commandLines(command: Node['children'][number]): string {
  const name = nameOf(command);
  const aliases = [...(command.aliases ?? [])].sort();
  const added = `    commands+=("${name}")\n`;
  if (aliases.length === 0) return added;
  const lines = aliases.map(
    (alias) => `        command_aliases+=("${alias}")\n        aliashash["${alias}"]="${name}"\n`,
  );
  return `${added}    if [[ -z "\${BASH_VERSION:-}" || "\${BASH_VERSINFO[0]:-}" -gt 3 ]]; then\n${lines.join('')}    fi\n`;
}

const byName = (flags: readonly ParsedFlag[]): ParsedFlag[] =>
  flags.filter(({ isHidden }) => !isHidden).sort((a, b) => (a.name < b.name ? -1 : 1));

const flagLines = (node: Node): string =>
  [
    ...byName(node.own).map((flag) => flagText(flag) + (node.local.includes(flag) ? localText(flag) : '')),
    ...byName(node.inherited).map(flagText),
  ].join('');

const add = (list: string, value: string): string => `    ${list}+=("${value}")\n`;

function flagText({ name, flag }: ParsedFlag): string {
  const { short, noValue, extensions } = flag;
  const handler =
    extensions === undefined ? undefined : `__argocd_handle_filename_extension_flag ${extensions.join('|')}`;
  const handled = (option: string): string =>
    handler === undefined ? '' : add('flags_with_completion', option) + add('flags_completion', handler);
  const long =
    noValue === undefined
      ? add('flags', `--${name}=`) + add('two_word_flags', `--${name}`)
      : add('flags', `--${name}`);
  if (short === undefined) return long + handled(`--${name}`);
  const list = noValue === undefined ? 'two_word_flags' : 'flags';
  return long + handled(`--${name}`) + add(list, `-${short}`) + handled(`-${short}`);
}

/** Commands below are not offered any more after one of these flags. */
function localText({ name, flag: { short, noValue } }: ParsedFlag): string {
  const options = [`--${name}`];
  if (noValue === undefined) options.push(`--${name}=`);
  if (short !== undefined) options.push(`-${short}`);
  return options.map((option) => add('local_nonpersistent_flags', option)).join('');
}

function requiredLines({ name, flag: { isRequired, short, noValue } }: ParsedFlag): string {
  if (isRequired !== true) return '';
  const long = add('must_have_one_flag', noValue === undefined ? `--${name}=` : `--${name}`);
  return short === undefined ? long : long + add('must_have_one_flag', `-${short}`);
}
