/** The settings on a real cluster: first start, changes by others and by us, conflicts. */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { KubeClient } from '../../src/cluster/client.ts';
import { getObject } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { Database } from '../../src/settings/database.ts';
import { initializeSettings } from '../../src/settings/initialize.ts';
import { kubeObjectSource } from '../../src/settings/kube-source.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { secretData } from '../../src/settings/objects.ts';
import { clusterClient, createNamespace, deleteNamespace, needsCluster } from '../cluster/support/k3s.ts';
import { configMapOf, secretOf } from './fake-source.ts';

const NAMESPACE = 'settings-live';
const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps', namespaced: true };
const PART_OF = { 'app.kubernetes.io/part-of': 'argocd' };

/** Waits until a condition holds. */
async function until(condition: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`still not true: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('settings in a real cluster', needsCluster, () => {
  let client: KubeClient;
  let settings: SettingsManager;

  before(async () => {
    client = clusterClient();
    await deleteNamespace(client, NAMESPACE);
    await createNamespace(client, NAMESPACE);
    const source = kubeObjectSource(client, NAMESPACE);
    await source.create(configMapOf('argocd-cm', { url: 'https://argocd.example.com' }));
    await source.create(secretOf('argocd-secret', {}, PART_OF));
    settings = await SettingsManager.open(source);
  });
  after(async () => {
    await settings?.close();
    await deleteNamespace(client, NAMESPACE);
    await client.close();
  });

  test('the first start creates what is missing', async () => {
    const created = await initializeSettings(settings);
    assert.equal(created.url, 'https://argocd.example.com');
    assert.equal(created.hasServerSignature, true);
    const source = kubeObjectSource(client, NAMESPACE);
    const stored = secretData(await source.get('Secret', 'argocd-secret'));
    assert.deepEqual([...stored.keys()].sort(), [
      'admin.password',
      'admin.passwordMtime',
      'server.secretkey',
      'tls.crt',
      'tls.key',
    ]);
    const password = secretData(await source.get('Secret', 'argocd-initial-admin-secret')).get('password');
    assert.equal(password?.length, 16);
    const again = await initializeSettings(settings);
    assert.deepEqual(again.serverSignature, created.serverSignature);
  });

  test('changes that somebody else makes arrive', async () => {
    const urls: string[] = [];
    const stop = settings.subscribe(({ url }) => urls.push(url));
    const data = { data: { url: 'https://new.example.com' } };
    await client.patch(CONFIG_MAPS, 'argocd-cm', 'merge', data, { namespace: NAMESPACE });
    await until(() => urls.length > 0);
    stop();
    assert.deepEqual(urls, ['https://new.example.com']);
  });

  test('clusters and repositories are stored as labelled secrets', async () => {
    const source = kubeObjectSource(client, NAMESPACE);
    const database = new Database(settings);
    const cluster = {
      server: 'https://prod.example.com',
      name: 'prod',
      config: { bearerToken: 'secret', tlsClientConfig: { insecure: false } },
    };
    await database.clusters.create(cluster);
    await database.repositories.create({ repo: 'https://git.example.com/apps', username: 'jane' });
    await assert.rejects(database.clusters.create(cluster), { code: 'ALREADY_EXISTS' });

    // Another replica has to see both.
    const other = await SettingsManager.open(source);
    try {
      const theirs = new Database(other);
      assert.equal(theirs.clusters.get('https://prod.example.com').config?.bearerToken, 'secret');
      assert.equal(theirs.repositories.get('https://git.example.com/apps').username, 'jane');
      assert.equal(theirs.getClusterId(cluster.server), database.getClusterId(cluster.server));
      await theirs.clusters.delete(cluster.server);
      await theirs.repositories.delete('https://git.example.com/apps');
      await until(() => !database.repositories.exists('https://git.example.com/apps'));
      await until(() => database.getClusterServersByName('prod').length === 0);
    } finally {
      await other.close();
    }
  });

  test('errors of the cluster keep their meaning', async () => {
    const source = kubeObjectSource(client, NAMESPACE);
    await assert.rejects(source.get('Secret', 'missing'), { code: 'NOT_FOUND' });
    await assert.rejects(source.delete('Secret', 'missing'), { code: 'NOT_FOUND' });
    await assert.rejects(source.create(configMapOf('argocd-cm', {})), { code: 'ALREADY_EXISTS' });
    const old: KubernetesObject = await source.get('ConfigMap', 'argocd-cm');
    await source.update({ ...old, data: { ...getObject(old, 'data'), url: 'https://1.example.com' } });
    await assert.rejects(source.update({ ...old, data: { url: 'https://2.example.com' } }), {
      code: 'CONFLICT',
    });
  });
});
