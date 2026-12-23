/** The whole of Argo CD deploys from Git to a real cluster. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoCd } from '../../src/index.ts';
import { clusterClient, deleteNamespace, needsCluster } from '../cluster/support/k3s.ts';
import { TestRepository } from '../git/support.ts';

const NAMESPACE = 'sdk-test';
const CONFIG_MAPS = { group: '', version: 'v1', name: 'configmaps' };

const configMap = (name: string, value: string): string =>
  `apiVersion: v1\nkind: ConfigMap\nmetadata: {name: ${name}}\ndata: {value: "${value}"}\n`;

test('installs itself, deploys, updates and deletes an application', needsCluster, async (t) => {
  const kube = clusterClient();
  let argocd: ArgoCd | undefined;
  t.after(async () => {
    await argocd?.close();
    await deleteNamespace(kube, NAMESPACE);
    kube.close();
  });
  await deleteNamespace(kube, NAMESPACE);
  const dataOf = async (name: string): Promise<unknown> => {
    const { data } = await kube.get(CONFIG_MAPS, name, { namespace: NAMESPACE });
    return (data as Record<string, unknown> | undefined)?.['value'];
  };

  const repository = new TestRepository();
  const first = repository.commit({
    'app/a.yaml': configMap('a', 'one'),
    'app/b.yaml': configMap('b', 'one'),
  });
  argocd = await ArgoCd.start({
    kubeconfig: process.env['KUBECONFIG_TEST'] ?? '',
    namespace: NAMESPACE,
    install: true,
    port: 0,
  });
  const client = argocd.client();

  await client.applications.create({
    application: {
      metadata: { name: 'web' },
      spec: {
        project: 'default',
        source: { repoURL: repository.url, path: 'app', targetRevision: 'HEAD' },
        destination: { server: 'https://kubernetes.default.svc', namespace: NAMESPACE },
        syncPolicy: { automated: { prune: true } },
      },
    },
  });
  const created = await client.waitForApplication('web', { timeoutMs: 30_000 });
  assert.equal(created.status?.sync?.revision, first);
  assert.equal(await dataOf('a'), 'one');

  // The second commit changes one object and leaves the other out.
  const second = repository.commit({ 'app/a.yaml': configMap('a', 'two'), 'app/b.yaml': '' });
  await client.applications.get({ name: 'web', refresh: 'normal' });
  const updated = await client.waitForApplication('web', { timeoutMs: 30_000 });
  assert.equal(updated.status?.sync?.revision, second);
  assert.equal(await dataOf('a'), 'two');
  await assert.rejects(dataOf('b'), { code: 'NOT_FOUND' });
  assert.deepEqual(
    updated.status?.history?.map(({ revision }) => revision),
    [first, second],
  );
  const tree = await client.applications.resourceTree({ applicationName: 'web' });
  assert.deepEqual(
    tree.nodes?.map(({ kind, name }) => `${kind}/${name}`),
    ['ConfigMap/a'],
  );

  await client.applications.delete({ name: 'web', cascade: true });
  await assert.rejects(client.waitForApplication('web', { timeoutMs: 30_000 }), {
    code: /NOT_FOUND|PERMISSION_DENIED/,
  });
  await assert.rejects(dataOf('a'), { code: 'NOT_FOUND' });
});
