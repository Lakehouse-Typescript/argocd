/** The cluster that Argo CD runs in, and the settings that are stored there. */
import type { Cli } from '../cli/cli.ts';
import { kubeConnection } from '../cli/kube.ts';
import { clientOptionsFromEnv } from '../cluster/cache-settings.ts';
import { type ClientMetrics, KubeClient } from '../cluster/client.ts';
import type { ClusterConnection } from '../cluster/config.ts';
import { Discovery } from '../cluster/discovery.ts';
import { Database } from '../settings/database.ts';
import { kubeObjectSource } from '../settings/kube-source.ts';
import { SettingsManager } from '../settings/manager.ts';
import { userAgent } from '../version.ts';

/** The cluster and the namespace of Argo CD. */
export interface HomeCluster {
  readonly connection: ClusterConnection;
  readonly client: KubeClient;
  readonly namespace: string;
}

/** Connects to the cluster that the flags of `kubectl` choose, or else to the one in which the program runs. */
export function openHomeCluster(cli: Cli, component: string, metrics?: ClientMetrics): HomeCluster {
  const { connection, namespace } = kubeConnection(cli);
  const client = new KubeClient(connection, {
    ...clientOptionsFromEnv(cli.env, cli.log),
    userAgent: userAgent(component),
    metrics,
    logger: cli.log,
  });
  cli.use(client);
  return { connection, namespace, client };
}

/** Reads the settings, clusters and repositories of Argo CD, and follows their changes. */
export async function openSettings(
  cli: Cli,
  { client, namespace }: Pick<HomeCluster, 'client' | 'namespace'>,
): Promise<{ settings: SettingsManager; database: Database }> {
  const { log: logger, signal } = cli;
  const settings = cli.use(
    await SettingsManager.open(kubeObjectSource(client, namespace), { logger, signal }),
  );
  const discovery = new Discovery(client);
  const getServerVersion = async (stop?: AbortSignal): Promise<string> =>
    (await discovery.serverVersion(stop)).gitVersion;
  return { settings, database: await Database.open(settings, { getServerVersion, logger, signal }) };
}
