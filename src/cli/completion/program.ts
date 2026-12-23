/** The commands for completion that `cobra` gives to programs which do not have their own, such as `argocd-server`. */
import { quote } from '../../gotemplate/strconv.ts';
import { CommandError } from '../exit.ts';
import { type Command, command, type LazyCommand } from '../parser/command.ts';
import { bool } from '../parser/flags.ts';

import { completeCommands } from './index.ts';
import { completionScript, type Shell } from './scripts.ts';

/** `completion`, and the hidden commands that its scripts call, for a program with other commands. */
export const programCompletion = (program: string): readonly (Command | LazyCommand)[] => [
  completionGroup(program),
  ...completeCommands,
];

const completionGroup = (program: string): Command => ({
  use: 'completion',
  short: 'Generate the autocompletion script for the specified shell',
  long: `Generate the autocompletion script for ${program} for the specified shell.
See each sub-command's help for details on how to use the generated script.`,
  commands: SHELLS.map((shell) => scriptCommand(program, shell)),
  complete: () => [],
});

const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;

const scriptCommand = (program: string, shell: Shell): Command =>
  command({
    use: shell,
    short: `Generate the autocompletion script for ${shell}`,
    long: ABOUT[shell](program),
    hidesFlagsInUsage: shell === 'bash',
    flags: { 'no-descriptions': bool({ usage: 'disable completion descriptions' }) },
    complete: () => [],
    run: async (cli, [extra], flags) => {
      if (extra !== undefined)
        throw new CommandError(`unknown command ${quote(extra)} for ${quote(cli.node.path)}`);
      cli.print(await completionScript(shell, program, !flags['no-descriptions']));
    },
  });

const ABOUT: Readonly<Record<Shell, (program: string) => string>> = {
  bash: (program) => `Generate the autocompletion script for the bash shell.

This script depends on the 'bash-completion' package.
If it is not installed already, you can install it via your OS's package manager.

To load completions in your current shell session:

	source <(${program} completion bash)

To load completions for every new session, execute once:

#### Linux:

	${program} completion bash > /etc/bash_completion.d/${program}

#### macOS:

	${program} completion bash > $(brew --prefix)/etc/bash_completion.d/${program}

You will need to start a new shell for this setup to take effect.`,
  zsh: (program) => `Generate the autocompletion script for the zsh shell.

If shell completion is not already enabled in your environment you will need
to enable it.  You can execute the following once:

	echo "autoload -U compinit; compinit" >> ~/.zshrc

To load completions in your current shell session:

	source <(${program} completion zsh)

To load completions for every new session, execute once:

#### Linux:

	${program} completion zsh > "\${fpath[1]}/_${program}"

#### macOS:

	${program} completion zsh > $(brew --prefix)/share/zsh/site-functions/_${program}

You will need to start a new shell for this setup to take effect.`,
  fish: (program) => `Generate the autocompletion script for the fish shell.

To load completions in your current shell session:

	${program} completion fish | source

To load completions for every new session, execute once:

	${program} completion fish > ~/.config/fish/completions/${program}.fish

You will need to start a new shell for this setup to take effect.`,
  powershell: (program) => `Generate the autocompletion script for powershell.

To load completions in your current shell session:

	${program} completion powershell | Out-String | Invoke-Expression

To load completions for every new session, add the output of the above command
to your powershell profile.`,
};
