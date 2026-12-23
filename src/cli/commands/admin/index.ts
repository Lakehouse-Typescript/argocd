/** `argocd admin`: commands that need access to the cluster of Argo CD rather than to its server. */
import type { LazyCommand } from '../../parser/command.ts';
import { text } from '../../parser/flags.ts';
import { helpGroup } from './common.ts';

const COMMANDS: readonly LazyCommand[] = [
  {
    use: 'app',
    short: 'Manage applications configuration',
    load: async () => (await import('./app.ts')).appCommand,
  },
  {
    use: 'cluster',
    short: 'Manage clusters configuration',
    load: async () => (await import('./cluster.ts')).clusterCommand,
  },
  {
    use: 'dashboard',
    short: 'Starts Argo CD Web UI locally',
    load: async () => (await import('./dashboard.ts')).dashboardCommand,
  },
  {
    use: 'export',
    short: 'Export all Argo CD data to stdout (default) or a file',
    load: async () => (await import('./export.ts')).exportCommand,
  },
  {
    use: 'import SOURCE',
    short: "Import Argo CD data from stdin (specify `-') or a file",
    load: async () => (await import('./import.ts')).importCommand,
  },
  {
    use: 'initial-password',
    short: 'Prints initial password to log in to Argo CD for the first time',
    load: async () => (await import('./passwords.ts')).initialPasswordCommand,
  },
  {
    use: 'notifications',
    short: 'Set of CLI commands that helps manage notifications settings',
    load: async () => (await import('./notifications.ts')).notificationsCommand,
  },
  {
    use: 'proj',
    short: 'Manage projects configuration',
    load: async () => (await import('./proj.ts')).projCommand,
  },
  {
    use: 'redis-initial-password',
    short: 'Ensure the Redis password exists, creating a new one if necessary.',
    load: async () => (await import('./passwords.ts')).redisPasswordCommand,
  },
  {
    use: 'repo',
    short: 'Manage repositories configuration',
    load: async () => (await import('./repo.ts')).repoCommand,
  },
  {
    use: 'settings',
    short: 'Provides set of commands for settings validation and troubleshooting',
    load: async () => (await import('./settings.ts')).settingsCommand,
  },
];

/** `argocd admin` */
export const adminCommand = helpGroup({
  use: 'admin',
  short: 'Contains a set of commands useful for Argo CD administrators and requires direct Kubernetes access',
  example: `# Access the Argo CD web UI
$ argocd admin dashboard

# Reset the initial admin password
$ argocd admin initial-password reset
`,
  flags: {
    logformat: text({ usage: 'Set the logging format. One of: json|text', default: 'json' }),
    loglevel: text({ usage: 'Set the logging level. One of: debug|info|warn|error', default: 'info' }),
  },
  commands: COMMANDS,
});
