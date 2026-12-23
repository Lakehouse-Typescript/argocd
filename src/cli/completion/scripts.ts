/** The completion scripts that ask the program while the user types, for a program with any name. */
import { ArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';

/** A shell with a script that asks the program. */
export type Shell = 'bash' | 'zsh' | 'fish' | 'powershell';

const TEMPLATES: Readonly<Record<Shell, () => Promise<string>>> = {
  bash: async () => (await import('./bash-v2-script.ts')).BASH_V2_SCRIPT,
  zsh: async () => (await import('./zsh-script.ts')).ZSH_SCRIPT,
  fish: async () => (await import('./fish-script.ts')).FISH_SCRIPT,
  powershell: async () => (await import('./powershell-script.ts')).POWERSHELL_SCRIPT,
};

/** Width of the name in the first line of a script. */
const TITLE_WIDTH = 36;

const NAMES = /(?<= for )argocd +(?= -\*-)|ARGOCD(?=_ACTIVE_HELP)|__argocd(?=CompleterBlock)|argocd/g;

/** The script for a program, which can offer descriptions of commands and flags or only their names. */
export async function completionScript(
  shell: Shell,
  program: string,
  hasDescriptions = true,
): Promise<string> {
  // The name becomes a part of commands.
  if (!/^[a-z][a-z0-9-]*$/.test(program))
    throw new ArgoError('INTERNAL', `${quote(program)} is no name for a completion script`);
  const variable = program.replaceAll('-', '_');
  const script = (await TEMPLATES[shell]()).replace(NAMES, (found, offset: number, text: string) => {
    if (found === 'ARGOCD') return variable.toUpperCase();
    if (found.endsWith(' ')) return program.padEnd(TITLE_WIDTH);
    if (found.startsWith('_')) return `__${variable}`;
    // Fish does not allow a minus in the names of functions.
    return shell === 'fish' && text[offset - 1] === '_' ? variable : program;
  });
  return hasDescriptions ? script : script.replace(' __complete ', ' __completeNoDesc ');
}
