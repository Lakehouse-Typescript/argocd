/** A real cluster for tests, named by the environment variable `KUBECONFIG_TEST`. */
import { KubeClient, type KubeClientOptions } from '../../../src/cluster/client.ts';
import type { ClusterConnection } from '../../../src/cluster/config.ts';
import { loadKubeconfig, selectConnection } from '../../../src/cluster/kubeconfig.ts';

const kubeconfig = process.env.KUBECONFIG_TEST ?? '';

/** Passed to `describe` and `test`: skips them when no cluster is configured. */
export const needsCluster = { skip: kubeconfig === '' && 'KUBECONFIG_TEST is not set' };

/** The oracle that links the cluster code of the original. It writes to the cluster of `KUBECONFIG`. */
export const CLUSTER_ORACLE = '/opt/oracle/bin/oracle-cluster';
if (kubeconfig !== '') process.env.KUBECONFIG = kubeconfig;

/** How to connect to the test cluster. */
export const clusterConnection = (): ClusterConnection =>
  selectConnection(loadKubeconfig({ path: kubeconfig }));

/** A client for the test cluster. */
export const clusterClient = (options: KubeClientOptions = {}): KubeClient =>
  new KubeClient(clusterConnection(), options);

const NAMESPACES = { group: '', version: 'v1', name: 'namespaces' };
const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps' };

/** Creates a namespace, which must start with `cluster-`. */
export async function createNamespace(client: KubeClient, name: string): Promise<void> {
  await client.create(NAMESPACES, { apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
}

/** Deletes a namespace and waits until it is gone. Does nothing when it does not exist. */
export async function deleteNamespace(client: KubeClient, name: string): Promise<void> {
  const isMissing = (error: unknown): true => {
    if (error instanceof Error && 'code' in error && error.code === 'NOT_FOUND') return true;
    throw error;
  };
  if ((await client.delete(NAMESPACES, name).catch(isMissing)) === true) return;
  // A failed test may leave finalizers behind, which would keep the namespace forever.
  for (const { metadata } of (await client.list(CONFIG_MAPS, { namespace: name })).items) {
    const patch = { metadata: { finalizers: null } };
    if (metadata?.name && metadata.finalizers)
      await client.patch(CONFIG_MAPS, metadata.name, 'merge', patch, { namespace: name }).catch(isMissing);
  }
  while ((await client.get(NAMESPACES, name).catch(isMissing)) !== true)
    await new Promise((resolve) => setTimeout(resolve, 200));
}
