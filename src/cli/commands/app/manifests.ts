/** `argocd app manifests` */
import type { Application } from '../../../api/types.ts';
import type { KubernetesObject } from '../../../kube/types.ts';
import { stringifyYaml } from '../../../yaml/index.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { GENERIC_ERROR } from '../../exit.ts';
import { command } from '../../parser/command.ts';
import { type FlagValues, int64s, text, texts } from '../../parser/flags.ts';
import { type AppName, appNameOf, appService, checkRevisions, getApp, positionOf } from './common.ts';
import { loadLocalManifests, withoutSecrets } from './local.ts';
import { objectOf, objectsOf } from './objects.ts';

const manifestFlags = {
  'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
  local: text({
    usage:
      "If set, show locally-generated manifests. Value is the absolute path to app manifests within the manifest repo. Example: '/home/username/apps/env/app-1'.",
  }),
  'local-repo-root': text({
    usage:
      "Path to the local repository root. Used together with --local allows setting the repository root. Example: '/home/username/apps'.",
    default: '.',
  }),
  revision: text({ usage: 'Show manifests at a specific revision' }),
  revisions: texts({
    usage: 'Show manifests at specific revisions for the source at position in source-positions',
  }),
  source: text({ usage: 'Source of manifests. One of: live|git', default: 'git' }),
  'source-names': texts({ usage: 'List of source names. Default is an empty array.' }),
  'source-positions': int64s({
    usage: 'List of source positions. Default is empty array. Counting start at 1.',
  }),
};

/** `argocd app manifests` */
export const manifestsCommand = command({
  use: 'manifests APPNAME',
  short: 'Print manifests of an application',
  example: `  # Get manifests for an application
  argocd app manifests my-app
  
  # Get manifests for an application at a specific revision
  argocd app manifests my-app --revision 0.0.1
  
  # Get manifests for a multi-source application at specific revisions for specific sources
  argocd app manifests my-app --revisions 0.0.1 --source-names src-base --revisions 0.0.2 --source-names src-values
  
  # Get manifests for a multi-source application at specific revisions for specific sources
  argocd app manifests my-app --revisions 0.0.1 --source-positions 1 --revisions 0.0.2 --source-positions 2`,
  flags: {
    ...manifestFlags,
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const { revisions, 'source-names': names } = flags;
    const positions = flags['source-positions'].map(Number);
    checkRevisions(cli, { revisions, positions, names }, GENERIC_ERROR);
    const name = appNameOf(argument, flags['app-namespace']);
    const client = await cli.connect();
    const app = await getApp(cli, client, name);
    positions.push(...names.map((source) => positionOf(cli, app, source)));
    const objects = await manifestsOf(cli, client, { app, name, positions }, flags);
    for (const object of objects) cli.print(`---\n${stringifyYaml(object)}\n`);
  },
});

interface Wanted {
  readonly app: Application;
  readonly name: AppName;
  readonly positions: number[];
}

/** `null` stands for a resource that is missing on that side. */
async function manifestsOf(
  cli: Cli,
  client: ApiClient,
  { app, name, positions }: Wanted,
  flags: FlagValues<typeof manifestFlags>,
): Promise<(KubernetesObject | null)[]> {
  const { source, local, revision, revisions, 'local-repo-root': root } = flags;
  const service = appService(client);
  const query = { applicationName: name.name, appNamespace: name.appNamespace };
  const { items = [] } = await service.managedResources(query, { signal: cli.signal });
  if (source === 'live') return items.map(({ liveState }) => objectOf(liveState) ?? null);
  if (source !== 'git') cli.fatal(`Unknown source type '${source}'`);
  if (local !== '')
    return withoutSecrets(cli, objectsOf(await loadLocalManifests(cli, client, app, { path: local, root })));
  const isForSources = revisions.length > 0 && positions.length > 0;
  if (!isForSources && revision === '') return items.map(({ targetState }) => objectOf(targetState) ?? null);
  const { manifests = [] } = await service.getManifests(
    { ...name, revision, ...(isForSources && { revisions, sourcePositions: positions }) },
    { signal: cli.signal },
  );
  return objectsOf(manifests);
}
