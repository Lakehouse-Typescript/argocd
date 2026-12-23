/** `argocd app list`, `get` and `logs`. */
import type { Application } from '../../../api/types.ts';
import { projectOf, qualifiedName, sourceOf } from '../../../application/index.ts';
import { errorMessage } from '../../../errors.ts';
import { compareStrings } from '../../../json/index.ts';
import { filterByCluster, filterByPath, filterByProjects, filterByRepo } from '../../../project/filters.ts';
import { matchingWindows } from '../../../project/sync-windows.ts';
import { type messages, Status, statusOf } from '../../../rpc/index.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { printResource, printResources, typedJson, unknownFormat } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, int, int64, text, texts, uint } from '../../parser/flags.ts';
import { appNameOf, appService, checkPosition, chosenPosition, getApp } from './common.ts';
import { appUrl, automation, clusterOf, printHeader, printResourceTable } from './details.ts';
import { printTree } from './tree.ts';

/** `argocd app list` */
export const listCommand = command({
  use: 'list',
  short: 'List applications',
  example: `  # List all apps
  argocd app list

  # List apps by label, in this example we listing apps that are children of another app (aka app-of-apps)
  argocd app list -l app.kubernetes.io/instance=my-app
  argocd app list -l app.kubernetes.io/instance!=my-app
  argocd app list -l app.kubernetes.io/instance
  argocd app list -l '!app.kubernetes.io/instance'
  argocd app list -l 'app.kubernetes.io/instance notin (my-app,other-app)'`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only list applications in namespace' }),
    cluster: text({ short: 'c', usage: 'List apps by cluster name or url' }),
    output: text({ short: 'o', usage: 'Output format. One of: wide|name|json|yaml', default: 'wide' }),
    path: text({ short: 'P', usage: 'List apps by path' }),
    project: texts({ short: 'p', usage: 'Filter by project name' }),
    repo: text({ short: 'r', usage: 'List apps by source repo URL' }),
    selector: text({
      short: 'l',
      usage:
        "List apps by label. Supports '=', '==', '!=', in, notin, exists & not exists. Matching apps must satisfy all of the specified label constraints.",
    }),
  },
  run: async (cli, _args, flags) => {
    const client = await cli.connect();
    const { output, selector, 'app-namespace': appNamespace, project: projects } = flags;
    const { items } = await appService(client).list({ selector, appNamespace }, { signal: cli.signal });
    let apps: readonly Application[] = items ?? [];
    if (projects.length > 0) apps = filterByProjects(apps, projects);
    if (flags.repo !== '') apps = filterByRepo(apps, flags.repo);
    if (flags.cluster !== '') apps = filterByCluster(apps, flags.cluster);
    if (flags.path !== '') apps = filterByPath(apps, flags.path);
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        apps.map((app) => typedJson('v1alpha1.Application', app)),
        output,
      );
    else if (output === 'name') for (const app of apps) cli.printLine(qualifiedName(app));
    else if (output === 'wide' || output === '') printApps(cli, apps, output === 'wide');
    else throw unknownFormat(output);
  },
});

/** Prints a table of applications. */
export function printApps(cli: Cli, apps: readonly Application[], isWide: boolean): void {
  const rows = apps.map((app) => {
    const { spec, status } = app;
    const { repoURL, path = '', targetRevision = '' } = sourceOf(spec);
    const columns = [
      qualifiedName(app),
      clusterOf(app),
      spec.destination.namespace ?? '',
      projectOf(app),
      status?.sync?.status ?? '',
      status?.health?.status ?? '',
      { off: 'Manual', on: 'Auto', prune: 'Auto-Prune' }[automation(app)],
      conditionsText(app),
    ];
    return [...columns, ...(isWide ? [repoURL, path, targetRevision] : [])].join('\t');
  });
  const header = 'NAME\tCLUSTER\tNAMESPACE\tPROJECT\tSTATUS\tHEALTH\tSYNCPOLICY\tCONDITIONS';
  cli.printTable([isWide ? `${header}\tREPO\tPATH\tTARGET` : header, ...rows]);
}

/** The types of the conditions, each with how often it is there. */
function conditionsText({ status }: Application): string {
  const counts = new Map<string, number>();
  for (const { type } of status?.conditions ?? []) counts.set(type, (counts.get(type) ?? 0) + 1);
  const texts = [...counts].map(([type, count]) => (count > 1 ? `${type}(${count})` : type));
  return texts.sort(compareStrings).join(',') || '<none>';
}

/** `argocd app get` */
export const getCommand = command({
  use: 'get APPNAME',
  short: 'Get application details',
  example: `  # Get basic details about the application "my-app" in wide format
  argocd app get my-app -o wide
  
  # Get detailed information about the application "my-app" in YAML format
  argocd app get my-app -o yaml
  
  # Get details of the application "my-app" in JSON format
  argocd get my-app -o json
  
  # Get application details and include information about the current operation
  argocd app get my-app --show-operation
  
  # Show application parameters and overrides
  argocd app get my-app --show-params
  
  # Show application parameters and overrides for a source at position 1 under spec.sources of app my-app
  argocd app get my-app --show-params --source-position 1
  
  # Show application parameters and overrides for a source named "test"
  argocd app get my-app --show-params --source-name test
  
  # Refresh application data when retrieving
  argocd app get my-app --refresh
  
  # Perform a hard refresh, including refreshing application data and target manifests cache
  argocd app get my-app --hard-refresh
  
  # Get application details and display them in a tree format
  argocd app get my-app --output tree
  
  # Get application details and display them in a detailed tree format
  argocd app get my-app --output tree=detailed`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only get application from namespace' }),
    'hard-refresh': bool({ usage: 'Refresh application data as well as target manifests cache' }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|tree', default: 'wide' }),
    refresh: bool({ usage: 'Refresh application data when retrieving' }),
    'show-operation': bool({ usage: 'Show application operation' }),
    'show-params': bool({ usage: 'Show application parameters and overrides' }),
    'source-name': text({ usage: 'Name of the source from the list of sources of the app.' }),
    'source-position': int({
      usage: 'Position of the source from the list of sources of the app. Counting starts at 1.',
      default: -1,
    }),
    timeout: uint({ usage: 'Time out after this many seconds' }),
  },
  run: async (cli, args, flags) => {
    const [argument] = args;
    if (argument === undefined) return cli.exitWithHelp();
    const client = await cli.connect();
    const name = appNameOf(argument, flags['app-namespace']);
    const refresh = flags['hard-refresh'] ? 'hard' : flags.refresh ? 'normal' : undefined;
    const app = await getInTime(cli, client, { ...name, ...(refresh && { refresh }) }, Number(flags.timeout));
    const choice = { position: flags['source-position'], name: flags['source-name'] };
    const position = chosenPosition(cli, app, choice);
    if (flags['show-params']) checkPosition(cli, app, position);
    const projects = client.service('project.ProjectService');
    const project = await projects.get({ name: app.spec.project }, { signal: cli.signal });
    const { output } = flags;
    if (output === 'json' || output === 'yaml') {
      printResource(cli, typedJson('v1alpha1.Application', app), output);
      return;
    }
    if (!['wide', '', 'tree', 'tree=detailed'].includes(output)) throw unknownFormat(output);
    printHeader(cli, app, {
      url: await appUrl(cli, client, app.metadata.name ?? ''),
      windows: matchingWindows(project.spec.syncWindows, app),
      showOperation: flags['show-operation'],
      showParameters: flags['show-params'],
      position,
    });
    if (output.startsWith('tree')) await printTree(cli, client, name, output === 'tree=detailed');
    else printResourceTable(cli, app);
  },
});

/** Gets an application. If that takes too long, which a refresh can do, gets it as it is. */
async function getInTime(
  cli: Cli,
  client: ApiClient,
  query: messages.ApplicationQuery,
  timeout: number,
): Promise<Application> {
  if (timeout === 0) return getApp(cli, client, query);
  const deadline = AbortSignal.timeout(timeout * 1000);
  try {
    return await appService(client).get(query, { signal: AbortSignal.any([cli.signal, deadline]) });
  } catch (error) {
    if (!deadline.aborted || cli.signal.aborted) throw error;
    const { refresh: _refresh, ...name } = query;
    return getApp(cli, client, name);
  }
}

/** `argocd app logs` */
export const logsCommand = command({
  use: 'logs APPNAME',
  short: 'Get logs of application pods',
  example: `  # Get logs of pods associated with the application "my-app"
  argocd app logs my-app
  
  # Get logs of pods associated with the application "my-app" in a specific resource group
  argocd app logs my-app --group my-group
  
  # Get logs of pods associated with the application "my-app" in a specific resource kind
  argocd app logs my-app --kind my-kind
  
  # Get logs of pods associated with the application "my-app" in a specific namespace
  argocd app logs my-app --namespace my-namespace
  
  # Get logs of pods associated with the application "my-app" for a specific resource name
  argocd app logs my-app --name my-resource
  
  # Stream logs in real-time for the application "my-app"
  argocd app logs my-app -f
  
  # Get the last N lines of logs for the application "my-app"
  argocd app logs my-app --tail 100
  
  # Get logs since a specified number of seconds ago
  argocd app logs my-app --since-seconds 3600
  
  # Get logs until a specified time (format: "2023-10-10T15:30:00Z")
  argocd app logs my-app --until-time "2023-10-10T15:30:00Z"
  
  # Filter logs to show only those containing a specific string
  argocd app logs my-app --filter "error"
  
  # Filter logs to show only those containing a specific string and match case
  argocd app logs my-app --filter "error" --match-case
  
  # Get logs for a specific container within the pods
  argocd app logs my-app -c my-container
  
  # Get previously terminated container logs
  argocd app logs my-app -p`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
    container: text({ short: 'c', usage: 'Optional container name' }),
    filter: text({ usage: 'Show logs contain this string' }),
    follow: bool({ short: 'f', usage: 'Specify if the logs should be streamed' }),
    group: text({ usage: 'Resource group' }),
    kind: text({ usage: 'Resource kind' }),
    'match-case': bool({ short: 'm', usage: 'Specify if the filter should be case-sensitive' }),
    name: text({ usage: 'Resource name' }),
    namespace: text({ usage: 'Resource namespace' }),
    previous: bool({
      short: 'p',
      usage: 'Specify if the previously terminated container logs should be returned',
    }),
    'since-seconds': int64({
      usage: 'A relative time in seconds before the current time from which to show logs',
    }),
    tail: int64({ usage: 'The number of lines from the end of the logs to show' }),
    'until-time': text({ usage: 'Show logs until this time' }),
  },
  run: async (cli, args, flags) => {
    const [argument] = args;
    if (argument === undefined) return cli.exitWithHelp();
    const client = await cli.connect();
    const query: messages.ApplicationPodLogsQuery = {
      ...appNameOf(argument, flags['app-namespace']),
      group: flags.group,
      namespace: flags.namespace,
      kind: flags.kind,
      resourceName: flags.name,
      follow: flags.follow,
      tailLines: Number(flags.tail),
      sinceSeconds: Number(flags['since-seconds']),
      untilTime: flags['until-time'],
      filter: flags.filter,
      matchCase: flags['match-case'],
      container: flags.container,
      previous: flags.previous,
    };
    for (let isDone = false; !isDone; query.sinceSeconds = 1) isDone = await printLogs(cli, client, query);
  },
});

/** Prints the lines of a log. False when the connection was lost and the user wants to follow the log. */
async function printLogs(
  cli: Cli,
  client: ApiClient,
  query: messages.ApplicationPodLogsQuery,
): Promise<boolean> {
  try {
    for await (const { content, last } of appService(client).podLogs(query, { signal: cli.signal })) {
      if (last) return true;
      cli.printLine(content);
    }
    return true;
  } catch (error) {
    if (statusOf(error).code === Status.Unavailable && query.follow === true) return false;
    return cli.fatal(`stream read failed: ${errorMessage(error)}`);
  }
}
