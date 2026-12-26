/** The command `argocd` and the list of its commands, whose code is loaded once it is needed. */

import { completeCommands } from './completion/index.ts';
import type { Defaults } from './defaults.ts';
import { globalFlags } from './global-flags.ts';
import { helpCommand } from './help-command.ts';
import type { Command, LazyCommand } from './parser/command.ts';
import { listPlugins } from './plugin.ts';

const COMMANDS: readonly LazyCommand[] = [
  {
    use: 'completion',
    short: 'Output shell completion code for the specified shell (bash, zsh or fish)',
    load: async () => (await import('./commands/completion.ts')).completionCommand,
  },
  {
    use: 'version',
    short: 'Print version information',
    load: async () => (await import('./commands/version.ts')).versionCommand,
  },
  {
    use: 'cluster',
    short: 'Manage cluster credentials',
    load: async () => (await import('./commands/cluster.ts')).clusterCommand,
  },
  {
    use: 'app',
    short: 'Manage applications',
    load: async () => (await import('./commands/app/index.ts')).appCommand,
  },
  {
    use: 'appset',
    short: 'Manage ApplicationSets',
    load: async () => (await import('./commands/appset.ts')).appSetCommand,
  },
  {
    use: 'login',
    short: 'Log in to Argo CD',
    load: async () => (await import('./commands/login.ts')).loginCommand,
  },
  {
    use: 'relogin',
    short: 'Refresh an expired authenticate token',
    load: async () => (await import('./commands/relogin.ts')).reloginCommand,
  },
  {
    use: 'repo',
    short: 'Manage repository connection parameters',
    load: async () => (await import('./commands/repo.ts')).repoCommand,
  },
  {
    use: 'repocreds',
    short: 'Manage credential templates for repositories',
    load: async () => (await import('./commands/repocreds.ts')).repoCredsCommand,
  },
  {
    use: 'context',
    aliases: ['ctx'],
    short: 'Switch between contexts',
    load: async () => (await import('./commands/context.ts')).contextCommand,
  },
  {
    use: 'proj',
    aliases: ['project'],
    short: 'Manage projects',
    load: async () => (await import('./commands/proj/index.ts')).projectCommand,
  },
  {
    use: 'account',
    short: 'Manage account settings',
    load: async () => (await import('./commands/account.ts')).accountCommand,
  },
  {
    use: 'logout',
    short: 'Log out from Argo CD',
    load: async () => (await import('./commands/logout.ts')).logoutCommand,
  },
  {
    use: 'cert',
    short: 'Manage repository certificates and SSH known hosts entries',
    load: async () => (await import('./commands/cert.ts')).certCommand,
  },
  {
    use: 'gpg',
    short: 'Manage GPG keys used for signature verification',
    load: async () => (await import('./commands/gpg.ts')).gpgCommand,
  },
  {
    use: 'admin',
    short:
      'Contains a set of commands useful for Argo CD administrators and requires direct Kubernetes access',
    load: async () => (await import('./commands/admin/index.ts')).adminCommand,
  },
  {
    use: 'configure',
    short: 'Manage local configuration',
    load: async () => (await import('./commands/configure.ts')).configureCommand,
  },
];

/** The root of all commands. */
export const rootCommand = (defaults: Defaults, name = 'argocd'): Command => ({
  use: name,
  short: `${name} controls an Argo CD server`,
  persistentFlags: globalFlags(defaults),
  commands: [...COMMANDS, helpCommand('argocd'), ...completeCommands],
  complete: (cli) => listPlugins(cli.env),
  run: (cli) => cli.exitWithHelp(0),
});
