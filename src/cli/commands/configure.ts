/** `argocd configure`: settings of the local configuration. */
import { clientKubeFlags } from '../kube-flags.ts';
import { configDirectory, promptsEnabled, writeLocalConfig } from '../local-config.ts';
import { command } from '../parser/command.ts';
import { bool } from '../parser/flags.ts';
import { requireConfig } from './context.ts';

/** `argocd configure` */
export const configureCommand = command({
  use: 'configure',
  short: 'Manage local configuration',
  example: `# Enable optional interactive prompts
argocd configure --prompts-enabled
argocd configure --prompts-enabled=true

# Disable optional interactive prompts
argocd configure --prompts-enabled=false`,
  flags: (defaults) => ({
    ...clientKubeFlags,
    'prompts-enabled': bool({
      usage: 'Enable (or disable) optional interactive prompts',
      default: promptsEnabled(defaults.text('config', `${configDirectory(defaults.env)}/config`)),
    }),
  }),
  run: async (cli, _args, flags) => {
    const config = requireConfig(cli);
    config.promptsEnabled = flags['prompts-enabled'];
    await writeLocalConfig(config, cli.options.config);
    cli.printLine('Successfully updated the following configuration settings:');
    cli.printLine(`prompts-enabled: ${config.promptsEnabled}`);
  },
});
