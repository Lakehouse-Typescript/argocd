/** `argocd app actions`: actions on resources, such as restarting a deployment. */
import { indentJson, parseJsonObject, stringifyJson } from '../../../json/index.ts';
import { gvkOf } from '../../../kube/types.ts';
import { Status, statusOf } from '../../../rpc/index.ts';
import { stringifyYaml } from '../../../yaml/index.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { orderedJson, typedJson } from '../../output.ts';
import { command, group } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { type AppName, appNameOf, appService, getApp } from './common.ts';
import { findObjects, managedResources, requestFor } from './resources.ts';

/** The resources of an application, and the application itself. */
async function resourcesWithActions(cli: Cli, client: ApiClient, name: AppName) {
  const resources = await managedResources(cli, client, name);
  const app = await getApp(cli, client, name);
  const { json } = typedJson('v1alpha1.Application', app);
  const type = { apiVersion: 'argoproj.io/v1alpha1', kind: 'Application' };
  return [...resources, { liveState: stringifyJson({ ...type, ...parseJsonObject(json) }) }];
}

const listCommand = command({
  use: 'list APPNAME',
  short: 'Lists available actions on a resource',
  example: `  # List all the available actions for an application
  argocd app actions list APPNAME`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    group: text({ usage: 'Group' }),
    kind: text({ usage: 'Kind' }),
    namespace: text({ usage: 'Namespace' }),
    out: text({ short: 'o', usage: 'Output format. One of: yaml, json' }),
    'resource-name': text({ usage: 'Name of resource' }),
  },
  run: async (cli, args, flags) => {
    const app = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const objects = findObjects(cli, await resourcesWithActions(cli, client, app), flags, true);
    const found: Record<'Group' | 'Kind' | 'Name' | 'Action' | 'Disabled', string | boolean>[] = [];
    for (const object of objects) {
      const request = requestFor(app, object);
      const { actions = [] } = await appService(client).listResourceActions(request, {
        signal: cli.signal,
      });
      for (const { name = '', disabled = false } of actions)
        found.push({
          Group: request.group,
          Kind: request.kind,
          Name: request.resourceName,
          Action: name,
          Disabled: disabled,
        });
    }
    const { out } = flags;
    if (out === 'yaml') cli.printLine(stringifyYaml(found.length === 0 ? null : found));
    else if (out === 'json') cli.printLine(actionsJson(found));
    else if (out === '')
      cli.printTable([
        'GROUP\tKIND\tNAME\tACTION\tDISABLED',
        ...found.map(({ Group, Kind, Name, Action, Disabled }) =>
          [Group, Kind, Name, Action, Disabled].join('\t'),
        ),
      ]);
  },
});

const actionsJson = (actions: readonly Record<string, unknown>[]): string =>
  actions.length === 0
    ? 'null'
    : indentJson(`[${actions.map((action) => orderedJson(action).json).join(',')}]`);

const runCommand = command({
  use: 'run APPNAME ACTION',
  short: 'Runs an available action on resource(s) matching the specified filters.',
  long: 'All filters except --kind are optional. Use --all to run the action on all matching resources if more than one resource matches the filters. Actions may only be run on resources that are represented in git and cannot be run on child resources.',
  example: `  # Run an available action for an application
  argocd app actions run APPNAME ACTION --kind KIND [--resource-name RESOURCE] [--namespace NAMESPACE] [--group GROUP]`,
  flags: {
    all: bool({ usage: 'Indicates whether to run the action on multiple matching resources' }),
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    group: text({ usage: 'Group of the resource on which the action should be run' }),
    kind: text({ usage: 'Kind of the resource on which the action should be run', isRequired: true }),
    namespace: text({ usage: 'Namespace of the resource on which the action should be run' }),
    'resource-name': text({ usage: 'Name of resource on which the action should be run' }),
  },
  run: async (cli, args, flags) => {
    const [argument, action] = args;
    if (args.length !== 2 || argument === undefined || action === undefined) return cli.exitWithHelp();
    const app = appNameOf(argument, flags['app-namespace']);
    const client = await cli.connect();
    const objects = findObjects(cli, await resourcesWithActions(cli, client, app), flags, flags.all);
    const groups = objects.map((object) => gvkOf(object).group);
    // Quirk of the original: the last one is not checked.
    if (groups.slice(0, -1).some((name) => name !== groups[0]))
      cli.fatal('Ambiguous resource group. Use flag --group to specify resource group explicitly.');
    for (const object of objects) await runAction(cli, client, { ...requestFor(app, object), action });
  },
});

type ActionRequest = ReturnType<typeof requestFor> & { readonly action: string };

/** Old servers only know the first version of the method. */
async function runAction(cli: Cli, client: ApiClient, request: ActionRequest): Promise<void> {
  const service = appService(client);
  try {
    await service.runResourceActionV2(request, { signal: cli.signal });
  } catch (error) {
    if (statusOf(error).code !== Status.Unimplemented) throw error;
    cli.printLine('RunResourceActionV2 is not supported by the server, falling back to RunResourceAction.');
    await service.runResourceAction(request, { signal: cli.signal });
  }
}

/** `argocd app actions` */
export const actionsCommand = group({
  use: 'actions',
  short: 'Manage Resource actions',
  example: `  # List all the available actions for an application
  argocd app actions list APPNAME
  
  # Run an available action for an application
  argocd app actions run APPNAME ACTION --kind KIND [--resource-name RESOURCE] [--namespace NAMESPACE] [--group GROUP]`,
  commands: [listCommand, runCommand],
});
