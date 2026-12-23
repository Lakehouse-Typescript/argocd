/** `argocd completion`: scripts that make a shell complete the commands. */
import { bashCompletion } from '../completion/bash.ts';
import { completionScript, type Shell } from '../completion/scripts.ts';
import { Exit } from '../exit.ts';
import { command } from '../parser/command.ts';

const isShell = (name: string): name is Shell => ['bash', 'zsh', 'fish', 'powershell'].includes(name);

/** `argocd completion` */
export const completionCommand = command({
  use: 'completion SHELL',
  short: 'Output shell completion code for the specified shell (bash, zsh or fish)',
  long: `Write bash, zsh or fish shell completion code to standard output.

For bash, ensure you have bash completions installed and enabled.
To access completions in your current shell, run
$ source <(argocd completion bash)
Alternatively, write it to a file and source in .bash_profile

For zsh, add the following to your ~/.zshrc file:
source <(argocd completion zsh)
compdef _argocd argocd

Optionally, also add the following, in case you are getting errors involving compdef & compinit such as command not found: compdef:
autoload -Uz compinit
compinit 
`,
  example: `# For bash
$ source <(argocd completion bash)

# For zsh
$ argocd completion zsh > _argocd
$ source _argocd

# For fish
$ argocd completion fish > ~/.config/fish/completions/argocd.fish
$ source ~/.config/fish/completions/argocd.fish

# For powershell
$ mkdir -Force "$HOME\\Documents\\PowerShell" | Out-Null
$ argocd completion powershell > $HOME\\Documents\\PowerShell\\argocd_completion.ps1

Add the following lines to your powershell profile

$ # ArgoCD tab completion
if (Test-Path "$HOME\\Documents\\PowerShell\\argocd_completion.ps1") {
    . "$HOME\\Documents\\PowerShell\\argocd_completion.ps1"
}

Then reload your profile
$ . $PROFILE
`,
  flags: {},
  run: async (cli, args) => {
    const [shell] = args;
    if (shell === undefined || args.length > 1) return cli.exitWithHelp();
    if (!isShell(shell)) {
      cli.printLine(`Invalid shell '${shell}'. The supported shells are bash, zsh and fish.`);
      throw new Exit(1);
    }
    // For bash, the original has an older kind of script, which knows all commands and flags.
    const { root } = cli.node;
    cli.print(await (shell === 'bash' ? bashCompletion(root) : completionScript(shell, root.name)));
  },
});
