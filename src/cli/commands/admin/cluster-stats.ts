/** `argocd admin cluster stats` and `shards`: how the controllers share the clusters. */
import type { Application, Cluster, ClusterInfo } from '../../../api/types.ts';
import { mapConcurrent } from '../../../async.ts';
import { cacheOptionsFromEnv, type OpenCache, openCache, type StoredAppState } from '../../../cache/index.ts';
import { parseCompression } from '../../../cache/redis-cache.ts';
import {
  ClusterSharding,
  SHARDING_ALGORITHMS,
  type ShardingAlgorithm,
} from '../../../controller/sharding.ts';
import { EnvironmentReader } from '../../../env.ts';
import { errorMessage } from '../../../errors.ts';
import { quote } from '../../../gotemplate/strconv.ts';
import { openProgramCache } from '../../../programs/cache.ts';
import { appStateFlags, redisFlags } from '../../../programs/flags.ts';
import { APPLICATIONS, CONFIG_MAPS, SECRETS } from '../../../server/resource-types.ts';
import type { Database } from '../../../settings/index.ts';
import { configMapData, secretData } from '../../../settings/objects.ts';
import type { Cli } from '../../cli.ts';
import type { Defaults } from '../../defaults.ts';
import { type KubeAccess, openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { bool, int, text } from '../../parser/flags.ts';
import { forwardToService } from '../../port-forward.ts';
import { listObjects, openDatabase, PODS } from './common.ts';

const statsFlags = (defaults: Defaults) => {
  const read = new EnvironmentReader(defaults.env);
  return {
    ...redisFlags(read),
    ...appStateFlags(read),
    'port-forward-redis': bool({
      usage: 'Automatically port-forward ha proxy redis from current namespace?',
      default: true,
    }),
    replicas: int({
      usage:
        'Application controller replicas count. Inferred from number of running controller pods if not specified',
    }),
    shard: int({ usage: 'Cluster shard filter', default: -1 }),
    'sharding-method': text({
      usage:
        'Sharding method. Defaults to what is set for sharding algorithm in argocd-cmd-params (legacy if not provided). Supported sharding methods are : [legacy, round-robin, consistent-hashing] ',
    }),
  };
};

/** A cluster with what its controller says about it. */
interface ClusterStatistics {
  readonly server: string;
  readonly shard: number;
  readonly namespaces: number;
  readonly info: ClusterInfo | undefined;
}

/** `argocd admin cluster stats` */
export const statsCommand = command({
  use: 'stats',
  short: 'Prints information cluster statistics and inferred shard number',
  example: `
#Display stats and shards for clusters 
argocd admin cluster stats

#Display Cluster Statistics for a Specific Shard
argocd admin cluster stats --shard=1

#In a multi-cluster environment to print stats for a specific cluster say(target-cluster)
argocd admin cluster stats target-cluster`,
  persistentFlags: kubeFlags,
  flags: statsFlags,
  run: async (cli) => {
    cli.log.setLevel('warn');
    const access = openKube(cli);
    const rows = (await readStatistics(cli, access, await countReplicas(cli, access))).map(
      ({ server, shard, namespaces, info }) =>
        [
          server,
          shard,
          info?.connectionState?.status ?? '',
          namespaces,
          info?.applicationsCount ?? 0,
          info?.cacheInfo?.resourcesCount ?? 0,
        ].join('\t'),
    );
    cli.printTable(['SERVER\tSHARD\tCONNECTION\tNAMESPACES COUNT\tAPPS COUNT\tRESOURCES COUNT', ...rows]);
  },
});

/** `argocd admin cluster shards` */
export const shardsCommand = command({
  use: 'shards',
  short:
    'Print information about each controller shard and the estimated portion of Kubernetes resources it is responsible for.',
  persistentFlags: kubeFlags,
  flags: statsFlags,
  run: async (cli) => {
    cli.log.setLevel('warn');
    const access = openKube(cli);
    const replicas = await countReplicas(cli, access);
    if (replicas === 0) return;
    const clusters = await readStatistics(cli, access, replicas);
    if (clusters.length === 0) return;
    const counts = new Map(Array.from({ length: replicas }, (_, shard) => [shard, 0]));
    for (const { shard, info } of clusters)
      counts.set(shard, (counts.get(shard) ?? 0) + (info?.cacheInfo?.resourcesCount ?? 0));
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    const average = Math.trunc(total / replicas);
    const rows = [...counts].map(
      ([shard, count]) => `${shard}\t${count}\t${percent(count, total)}\t${percent(count, average)}`,
    );
    cli.printTable([`SHARD\tRESOURCES COUNT\t% OF TOTAL\t% OF AVG PER SHARD (${average})`, ...rows]);
  },
});

function percent(part: number, whole: number): string {
  if (whole === 0) return part === 0 ? 'NaN%' : '+Inf%';
  const value = (part / whole) * 100;
  // Go rounds halves to the even number.
  const rounded = value % 1 === 0.5 ? 2 * Math.round(value / 2) : Math.round(value);
  return `${rounded}%`;
}

/** The number of controllers that the user gives or that run. */
async function countReplicas(cli: Cli, { client, namespace }: KubeAccess): Promise<number> {
  const { replicas } = cli.valuesOf(statsFlags);
  if (replicas > 0) return replicas;
  const labelSelector = `app.kubernetes.io/name=${cli.options['controller-name']}`;
  return (await listObjects(client, PODS, { namespace, labelSelector, signal: cli.signal })).length;
}

const PARALLEL_READS = 10;

async function readStatistics(cli: Cli, access: KubeAccess, replicas: number): Promise<ClusterStatistics[]> {
  const { client, namespace } = access;
  const { shard: wantedShard } = cli.valuesOf(statsFlags);
  const { database } = await openDatabase(cli, access);
  const clusters = database.listClusters();
  const objects = await listObjects(client, APPLICATIONS, { namespace, signal: cli.signal });
  const apps = objects as object[] as Application[];
  const algorithm = await shardingAlgorithm(cli, access);
  const shards = assignShards(database, clusters, apps, { replicas, algorithm });
  const state = await openState(cli, access);
  const namespaces = await usedNamespaces(cli, database, apps);
  const chosen = clusters
    .map(({ server, info }) => ({ server, info, shard: shards.get(server) ?? 0 }))
    .filter(({ shard }) => wantedShard === -1 || shard === wantedShard);
  return mapConcurrent(chosen, PARALLEL_READS, async ({ server, shard, info }) => ({
    server,
    shard,
    namespaces: namespaces.get(server)?.size ?? 0,
    // Without the cache there still is something to show.
    info: (await state.getClusterInfo(server).catch(() => undefined)) ?? info,
  }));
}

/** The algorithm of the flag, or else that of the settings of the controllers. */
async function shardingAlgorithm(cli: Cli, { client, namespace }: KubeAccess): Promise<ShardingAlgorithm> {
  const settings = 'argocd-cmd-params-cm';
  let name: string = cli.valuesOf(statsFlags)['sharding-method'];
  if (name === '') {
    try {
      const object = await client.get(CONFIG_MAPS, settings, { namespace, signal: cli.signal });
      name = configMapData(object).get('controller.sharding.algorithm') ?? 'legacy';
    } catch {
      cli.log.warn(
        `${settings} was not found in namespace ${namespace}, using default sharding algorithm of legacy`,
      );
      return 'legacy';
    }
  }
  const algorithm = SHARDING_ALGORITHMS.find((known) => known === name);
  if (algorithm !== undefined) return algorithm;
  cli.log.warn(`distribution type ${name} is not supported, defaulting to legacy`);
  return 'legacy';
}

function assignShards(
  database: Database,
  clusters: readonly Cluster[],
  apps: readonly Application[],
  options: { readonly replicas: number; readonly algorithm: ShardingAlgorithm },
): ReadonlyMap<string, number> {
  if (options.replicas === 0) return new Map();
  const sharding = new ClusterSharding(options);
  for (const cluster of clusters) sharding.setCluster({ id: database.getClusterId(cluster.server), cluster });
  for (const app of apps) sharding.setApplication(app);
  return sharding.distribution;
}

/** The namespaces that applications deploy to, by cluster. */
async function usedNamespaces(
  cli: Cli,
  database: Database,
  apps: readonly Application[],
): Promise<Map<string, Set<string>>> {
  const namespaces = new Map<string, Set<string>>();
  for (const { metadata, spec } of apps) {
    const { name = '', namespace = '' } = metadata;
    try {
      const { server } = await database.getDestinationCluster(spec.destination);
      const known = namespaces.get(server) ?? new Set();
      namespaces.set(server, known.add(spec.destination.namespace ?? ''));
    } catch (error) {
      const title = quote(namespace === '' ? name : `${namespace}/${name}`);
      cli.log.warn(
        `Skipping application ${title} because its destination cluster could not be resolved: ${errorMessage(error)}`,
      );
    }
  }
  return namespaces;
}

/** Opens the cache that the controllers write to: the Redis of the cluster, or the one of the flags. */
async function openState(cli: Cli, access: KubeAccess): Promise<StoredAppState> {
  const flags = cli.valuesOf(statsFlags);
  const cache = flags['port-forward-redis']
    ? await openForwardedCache(cli, access)
    : await openProgramCache(cli, flags);
  return cli.use(cache).appState;
}

const REDIS_PORT = 6379;

async function openForwardedCache(cli: Cli, access: KubeAccess): Promise<OpenCache> {
  const { 'redis-haproxy-name': proxy, 'redis-name': server, 'redis-compress': compression } = cli.options;
  const address = await forwardToService(cli, access, { names: [proxy, server], port: REDIS_PORT });
  const options = cacheOptionsFromEnv({}, cli.log);
  const { redis } = options;
  const password = await redisPassword(cli, access);
  return openCache(
    {
      ...options,
      compression: parseCompression(compression),
      redis: redis && { ...redis, address, password },
    },
    { logger: cli.log },
  );
}

async function redisPassword(cli: Cli, { client, namespace }: KubeAccess): Promise<string> {
  const place = `secret ${namespace}/argocd-redis`;
  let problem = `${place} does not contain key auth`;
  try {
    const secret = await client.get(SECRETS, 'argocd-redis', { namespace, signal: cli.signal });
    const password = secretData(secret).get('auth');
    if (password !== undefined) return password;
  } catch (error) {
    problem = `failed to get ${place}: ${errorMessage(error)}`;
  }
  cli.log.warn(`Failed to fetch & set redis password for namespace ${namespace}: ${problem}`);
  return '';
}
