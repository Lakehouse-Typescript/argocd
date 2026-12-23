/** `argocd proj windows`: times in which applications may or may not be synced. */
import type { AppProject, InlineSyncWindow } from '../../../api/types.ts';
import { ArgoError } from '../../../errors.ts';
import { addWindow, deleteWindow, isWindowActive, updateWindow } from '../../../project/sync-windows.ts';
import { onlyArgument, takeArguments } from '../../arguments.ts';
import { parseNumber } from '../../numbers.ts';
import { printResources, typedJson, unknownFormat } from '../../output.ts';
import { type Command, command, group } from '../../parser/command.ts';
import { bool, text, textList } from '../../parser/flags.ts';
import { openProject, updateProject } from './common.ts';

/** Changes one setting of a window. */
const toggle =
  (change: Pick<InlineSyncWindow, 'manualSync' | 'syncOverrun'>): NonNullable<Command['run']> =>
  async (cli, args) => {
    const [name, text] = takeArguments(cli, args, 2);
    const id = parseNumber(text);
    const { client, project } = await openProject(cli, name);
    const window = project.spec.syncWindows?.[id];
    if (window === undefined) throw new ArgoError('NOT_FOUND', `window with id '${id}' not found`);
    Object.assign(window, change);
    await updateProject(cli, client, project);
  };

const disableManualSyncCommand = command({
  use: 'disable-manual-sync PROJECT ID',
  short: 'Disable manual sync for a sync window',
  long: 'Disable manual sync for a sync window. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `
#Disable manual sync for a sync window for the Project
argocd proj windows disable-manual-sync PROJECT ID

#Disabling manual sync for a windows set on the default project with Id 0
argocd proj windows disable-manual-sync default 0`,
  flags: {},
  run: toggle({ manualSync: false }),
});

const enableManualSyncCommand = command({
  use: 'enable-manual-sync PROJECT ID',
  short: 'Enable manual sync for a sync window',
  long: 'Enable manual sync for a sync window. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `
#Enabling manual sync for a general case
argocd proj windows enable-manual-sync PROJECT ID

#Enabling manual sync for a windows set on the default project with Id 2
argocd proj windows enable-manual-sync default 2

#Enabling manual sync with a custom message
argocd proj windows enable-manual-sync my-app-project --message "Manual sync initiated by admin`,
  flags: {},
  run: toggle({ manualSync: true }),
});

const disableOverrunCommand = command({
  use: 'disable-sync-overrun PROJECT ID',
  short: 'Disable sync overrun for a sync window',
  long: 'Disable sync overrun for a sync window. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `
#Disable sync overrun for a sync window for the Project
argocd proj windows disable-sync-overrun PROJECT ID

#Disabling sync overrun for a window set on the default project with Id 0
argocd proj windows disable-sync-overrun default 0`,
  flags: {},
  run: toggle({ syncOverrun: false }),
});

const enableOverrunCommand = command({
  use: 'enable-sync-overrun PROJECT ID',
  short: 'Enable sync overrun for a sync window',
  long: 'Enable sync overrun for a sync window. When enabled on a deny window, syncs that started before the deny window will be allowed to continue. When enabled on an allow window, syncs that started during the allow window can continue after the window ends. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `
#Enable sync overrun for a sync window
argocd proj windows enable-sync-overrun PROJECT ID

#Enabling sync overrun for a window set on the default project with Id 2
argocd proj windows enable-sync-overrun default 2`,
  flags: {},
  run: toggle({ syncOverrun: true }),
});

const addCommand = command({
  use: 'add PROJECT',
  short: 'Add a sync window to a project',
  example: `
#Add a 1 hour allow sync window
argocd proj windows add PROJECT \\
    --kind allow \\
    --schedule "0 22 * * *" \\
    --duration 1h \\
    --applications "*" \\
    --description "Ticket 123"

#Add a deny sync window with the ability to manually sync and sync overrun.
argocd proj windows add PROJECT \\
    --kind deny \\
    --schedule "30 10 * * *" \\
    --duration 30m \\
    --applications "prod-\\\\*,website" \\
    --namespaces "default,\\\\*-prod" \\
    --clusters "prod,staging" \\
    --manual-sync \\
    --sync-overrun \\
    --description "Ticket 123"`,
  flags: {
    applications: textList({
      usage:
        'Applications that the schedule will be applied to. Comma separated, wildcards supported (e.g. --applications prod-\\*,website)',
    }),
    clusters: textList({
      usage:
        'Clusters that the schedule will be applied to. Comma separated, wildcards supported (e.g. --clusters prod,staging)',
    }),
    description: text({ usage: 'Sync window description' }),
    duration: text({ usage: 'Sync window duration. (e.g. --duration 1h)' }),
    kind: text({ short: 'k', usage: 'Sync window kind, either allow or deny' }),
    'manual-sync': bool({ usage: 'Allow manual syncs for both deny and allow windows' }),
    namespaces: textList({
      usage:
        'Namespaces that the schedule will be applied to. Comma separated, wildcards supported (e.g. --namespaces default,\\*-prod)',
    }),
    schedule: text({ usage: 'Sync window schedule in cron format. (e.g. --schedule "0 22 * * *")' }),
    'sync-overrun': bool({
      usage:
        'Allow syncs to continue: for deny windows, syncs that started before the window; for allow windows, syncs that started during the window',
    }),
    'time-zone': text({ usage: 'Time zone of the sync window', default: 'UTC' }),
    'use-and-operator': bool({
      usage:
        'Use AND operator for matching applications, namespaces and clusters instead of the default OR operator',
    }),
  },
  run: async (cli, args, flags) => {
    const { client, project } = await openProject(cli, onlyArgument(cli, args));
    const { kind, schedule, duration, applications, namespaces, clusters, description } = flags;
    const window: InlineSyncWindow = {
      ...{ kind, schedule, duration, applications, namespaces, clusters, description },
      manualSync: flags['manual-sync'],
      syncOverrun: flags['sync-overrun'],
      timeZone: flags['time-zone'],
      andOperator: flags['use-and-operator'],
    };
    await updateProject(cli, client, addWindow(project, window, cli.log));
  },
});

const deleteCommand = command({
  use: 'delete PROJECT ID',
  short:
    'Delete a sync window from a project. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `
#Delete a sync window from a project (default) with ID 0
argocd proj windows delete default 0

#Delete a sync window from a project (new-project) with ID 1
argocd proj windows delete new-project 1`,
  flags: {},
  run: async (cli, args) => {
    const [name, text] = takeArguments(cli, args, 2);
    const id = parseNumber(text);
    const { client, project } = await openProject(cli, name);
    const changed = deleteWindow(project, id);
    if (await cli.confirm('Are you sure you want to delete sync window? [y/n]'))
      await updateProject(cli, client, changed);
    else cli.printLine('The command to delete the sync window was cancelled');
  },
});

const updateCommand = command({
  use: 'update PROJECT ID',
  short: 'Update a project sync window',
  long: 'Update a project sync window. Requires ID which can be found by running "argocd proj windows list PROJECT"',
  example: `# Change a sync window's schedule
argocd proj windows update PROJECT ID \\
    --schedule "0 20 * * *"
`,
  flags: {
    applications: textList({
      usage:
        'Applications that the schedule will be applied to. Comma separated, wildcards supported (e.g. --applications prod-\\*,website)',
    }),
    clusters: textList({
      usage:
        'Clusters that the schedule will be applied to. Comma separated, wildcards supported (e.g. --clusters prod,staging)',
    }),
    description: text({ usage: 'Sync window description' }),
    duration: text({ usage: 'Sync window duration. (e.g. --duration 1h)' }),
    namespaces: textList({
      usage:
        'Namespaces that the schedule will be applied to. Comma separated, wildcards supported (e.g. --namespaces default,\\*-prod)',
    }),
    schedule: text({ usage: 'Sync window schedule in cron format. (e.g. --schedule "0 22 * * *")' }),
    'time-zone': text({
      usage: 'Time zone of the sync window. (e.g. --time-zone "America/New_York")',
      default: 'UTC',
    }),
  },
  run: async (cli, args, flags) => {
    const [name, text] = takeArguments(cli, args, 2);
    const id = parseNumber(text);
    const { client, project } = await openProject(cli, name);
    const { schedule, duration, applications, namespaces, clusters, description } = flags;
    const change = { schedule, duration, applications, namespaces, clusters, description };
    const { syncWindows = [] } = project.spec;
    // Quirk of the original: an unknown id is no error.
    project.spec.syncWindows = syncWindows.map((window, index) =>
      index === id ? updateWindow(window, { ...change, timeZone: flags['time-zone'] }) : window,
    );
    await updateProject(cli, client, project);
  },
});

const listCommand = command({
  use: 'list PROJECT',
  short: 'List project sync windows',
  example: `
#List project windows
argocd proj windows list PROJECT

#List project windows in yaml format
argocd proj windows list PROJECT -o yaml

#List project windows info for a project name (test-project)
argocd proj windows list test-project`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
  },
  run: async (cli, args, { output }) => {
    const { project } = await openProject(cli, onlyArgument(cli, args));
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        (project.spec.syncWindows ?? []).map((window) => typedJson('v1alpha1.InlineSyncWindow', window)),
        output,
      );
    else if (output === 'wide' || output === '') cli.printTable(windowRows(project));
    else throw unknownFormat(output);
  },
});

const COLUMNS =
  'ID\tSTATUS\tKIND\tSCHEDULE\tDURATION\tAPPLICATIONS\tNAMESPACES\tCLUSTERS\tMANUALSYNC\tSYNCOVERRUN\tTIMEZONE\tUSEANDOPERATOR\t';

function windowRows({ spec: { syncWindows = [] } }: AppProject): string[] {
  const list = (items: readonly string[] | undefined): string => items?.join(',') || '-';
  const setting = (isEnabled = false): string => (isEnabled ? 'Enabled' : 'Disabled');
  const rows = syncWindows.map((window, id) => {
    const { kind = '', schedule = '', duration = '', timeZone = '' } = window;
    return [
      ...[id, isActive(window) ? 'Active' : 'Inactive', kind, schedule, duration],
      ...[list(window.applications), list(window.namespaces), list(window.clusters)],
      ...[setting(window.manualSync), setting(window.syncOverrun), timeZone, setting(window.andOperator)],
      '',
    ].join('\t');
  });
  return [COLUMNS, ...rows];
}

/** A window that cannot be read is not active. */
function isActive(window: InlineSyncWindow): boolean {
  try {
    return isWindowActive(window);
  } catch {
    return false;
  }
}

/** `argocd proj windows` */
export const windowsCommand = group({
  use: 'windows',
  short: "Manage a project's sync windows",
  example: `
#Add a sync window to a project
argocd proj windows add my-project \\
--schedule "0 0 * * 1-5" \\
--duration 3600 \\
--prune

#Delete a sync window from a project
argocd proj windows delete <project-name> <window-id>

#List project sync windows
argocd proj windows list <project-name>`,
  commands: [
    listCommand,
    addCommand,
    updateCommand,
    deleteCommand,
    enableManualSyncCommand,
    disableManualSyncCommand,
    enableOverrunCommand,
    disableOverrunCommand,
  ],
});
