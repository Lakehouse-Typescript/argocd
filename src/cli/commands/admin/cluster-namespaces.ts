/** `argocd admin cluster namespaces`: which namespaces the applications use, and limiting clusters to them. */
import type { Application, Cluster } from '../../../api/types.ts';
import { withContext, wrapError } from '../../../errors.ts';
import { matchGlob } from '../../../glob/index.ts';
import { compareStrings } from '../../../json/index.ts';
import { APPLICATIONS } from '../../../server/resource-types.ts';
import type { Database } from '../../../settings/index.ts';
import type { Cli } from '../../cli.ts';
import { openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { bool, int } from '../../parser/flags.ts';
import { listObjects, openDatabase } from './common.ts';

interface Usage {
  readonly database: Database;
  readonly clusters: readonly { readonly server: string; readonly namespaces: string[] }[];
}

/** Finds the namespaces that applications use in every cluster. */
async function namespaceUsage(cli: Cli): Promise<Usage> {
  const access = openKube(cli);
  const { client, namespace } = access;
  const { database } = await openDatabase(cli, access);
  const list = listObjects(client, APPLICATIONS, { namespace, signal: cli.signal });
  const apps = (await withContext('error listing application', list)) as object[] as Application[];
  const namespaces = new Map(database.listClusters().map(({ server }) => [server, new Set<string>()]));
  for (const { spec, status } of apps) {
    const { server } = await withContext(
      'error validating application destination',
      database.getDestinationCluster(spec.destination),
    );
    // Some applications have a target namespace that they do not use.
    const resources = status?.resources ?? [];
    const used = resources.length > 0 ? resources : [spec.destination];
    for (const { namespace: name = '' } of used)
      if (name !== '' || resources.length === 0) namespaces.get(server)?.add(name);
  }
  const shortestFirst = (a: string, b: string): number => a.length - b.length || compareStrings(a, b);
  const clusters = [...namespaces].map(([server, names]) => ({
    server,
    namespaces: [...names].sort(shortestFirst),
  }));
  return { database, clusters };
}

const SHOWN_NAMESPACES = 4;

const enableCommand = command({
  use: 'enable-namespaced-mode PATTERN',
  short: 'Enable namespaced mode for clusters which name matches to the specified pattern.',
  persistentFlags: kubeFlags,
  flags: {
    'cluster-resources': bool({ usage: 'Indicates if cluster level resources should be managed.' }),
    'dry-run': bool({ usage: 'Print what will be performed', default: true }),
    'max-namespace-count': int({
      usage:
        'Max number of namespaces that cluster should managed managed namespaces is less or equal to specified count',
    }),
  },
  run: async (cli, args, flags) => {
    cli.log.setLevel('warn');
    const [pattern] = args;
    if (pattern === undefined) return cli.exitWithHelp();
    const { database, clusters } = await namespaceUsage(cli);
    for (const { server, namespaces } of clusters) {
      const isWanted = namespaces.length > 0 && namespaces.length <= flags['max-namespace-count'];
      if (!isWanted || !matchGlob(pattern, server, '', cli.log)) continue;
      const cluster = clusterAt(database, server);
      cli.print(`Setting cluster ${server} namespaces to [${namespaces.join(' ')}]...`);
      const changed = { ...cluster, namespaces, clusterResources: flags['cluster-resources'] };
      await saveCluster(cli, database, changed, flags['dry-run']);
    }
  },
});

const disableCommand = command({
  use: 'disable-namespaced-mode PATTERN',
  short: 'Disable namespaced mode for clusters which name matches to the specified pattern.',
  persistentFlags: kubeFlags,
  flags: {
    'dry-run': bool({ usage: 'Print what will be performed', default: true }),
  },
  run: async (cli, args, flags) => {
    cli.log.setLevel('warn');
    const [pattern] = args;
    if (pattern === undefined) return cli.exitWithHelp();
    const { database, clusters } = await namespaceUsage(cli);
    for (const { server } of clusters) {
      if (!matchGlob(pattern, server, '', cli.log)) continue;
      const { namespaces = [], ...cluster } = clusterAt(database, server);
      if (!namespaces?.length) continue;
      cli.print(`Disabling namespaced mode for cluster ${server}...`);
      await saveCluster(cli, database, cluster, flags['dry-run']);
    }
  },
});

function clusterAt(database: Database, server: string): Cluster {
  try {
    return database.getCluster(server);
  } catch (error) {
    throw wrapError('error getting cluster from server', error);
  }
}

async function saveCluster(cli: Cli, database: Database, cluster: Cluster, isDryRun: boolean): Promise<void> {
  if (!isDryRun) await withContext('error updating cluster', database.clusters.update(cluster, cli.signal));
  cli.printLine(isDryRun ? 'done (dry run)' : 'done');
}

/** `argocd admin cluster namespaces` */
export const namespacesCommand = {
  ...command({
    use: 'namespaces',
    short: 'Print information namespaces which Argo CD manages in each cluster.',
    flags: {},
    persistentFlags: kubeFlags,
    run: async (cli) => {
      cli.log.setLevel('warn');
      const { clusters } = await namespaceUsage(cli);
      const rows = clusters.map(({ server, namespaces }) => {
        const shown = namespaces.slice(0, SHOWN_NAMESPACES).join(',');
        const count = namespaces.length > SHOWN_NAMESPACES ? ` (total ${namespaces.length})` : '';
        return `${server}\t${shown}${count}`;
      });
      cli.printTable(['CLUSTER\tNAMESPACES', ...rows]);
    },
  }),
  commands: [enableCommand, disableCommand],
};
