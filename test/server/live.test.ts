/**
 * Both servers replace the token of a real service account on the cluster of `KUBECONFIG_TEST`. This cannot be
 * recorded, as only a real cluster makes such tokens.
 */
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { KubeClient } from '../../src/cluster/client.ts';
import { getObject, getString } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { SECRETS, SERVICE_ACCOUNTS } from '../../src/server/resource-types.ts';
import { clusterClient, clusterConnection, needsCluster } from '../cluster/support/k3s.ts';
import { secretOf } from '../settings/fake-source.ts';
import { realCluster, type Scene, send, startOriginal, startOurs } from './scene.ts';

const RBAC = { group: 'rbac.authorization.k8s.io', version: 'v1', namespaced: true };
const rbacObject = (kind: string, fields: object): KubernetesObject => ({
  apiVersion: 'rbac.authorization.k8s.io/v1',
  kind,
  metadata: { name: 'manager' },
  ...fields,
});
const tokenIn = (secret: KubernetesObject): string =>
  Buffer.from(getString(getObject(secret, 'data') ?? {}, 'token') ?? '', 'base64').toString();

/** A service account that may replace its own token, and that token. */
async function createManager(client: KubeClient, namespace: string): Promise<string> {
  const options = { namespace };
  await client.create(
    SERVICE_ACCOUNTS,
    {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: 'manager' },
      secrets: [{ name: 'manager-token-old' }, { name: 'other' }],
    },
    options,
  );
  const rules = [{ apiGroups: [''], resources: ['secrets', 'serviceaccounts'], verbs: ['*'] }];
  await client.create({ ...RBAC, name: 'roles' }, rbacObject('Role', { rules }), options);
  const roleRef = { apiGroup: RBAC.group, kind: 'Role', name: 'manager' };
  const subjects = [{ kind: 'ServiceAccount', name: 'manager', namespace }];
  await client.create(
    { ...RBAC, name: 'rolebindings' },
    rbacObject('RoleBinding', { roleRef, subjects }),
    options,
  );
  await client.create(
    SECRETS,
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'manager-token-old',
        annotations: { 'kubernetes.io/service-account.name': 'manager', note: 'kept' },
      },
      type: 'kubernetes.io/service-account-token',
    },
    options,
  );
  for (;;) {
    const token = tokenIn(await client.get(SECRETS, 'manager-token-old', options));
    if (token !== '') return token;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Lets a server replace the token, and returns all that can be seen afterwards. */
async function rotate(t: TestContext, namespace: string, isOurs: boolean): Promise<unknown> {
  const scene: Scene = { steps: [] };
  const cluster = await realCluster(t, namespace, scene);
  const client = clusterClient();
  t.after(() => client.close());
  const old = await createManager(client, namespace);
  const { server } = clusterConnection();
  const data = {
    name: 'target',
    server,
    config: JSON.stringify({ bearerToken: old, tlsClientConfig: { insecure: true } }),
    namespaces: namespace,
  };
  const labels = { 'argocd.argoproj.io/secret-type': 'cluster' };
  await client.create(SECRETS, secretOf('target', data, labels), { namespace });
  const url = isOurs
    ? `http://127.0.0.1:${(await startOurs(t, scene, cluster)).port}`
    : (await startOriginal(t, scene, cluster)).url;

  const path = `/api/v1/clusters/${encodeURIComponent(server)}`;
  const answer = await send(url, { as: 'admin:login', method: 'POST', path: `${path}/rotate-auth` });
  const { items } = await client.list(SECRETS, { namespace });
  const tokens = items.filter(({ type }) => type === 'kubernetes.io/service-account-token');
  const [token] = tokens;
  assert.ok(token);
  const config = getString(
    getObject(await client.get(SECRETS, 'target', { namespace }), 'data') ?? {},
    'config',
  );
  const { bearerToken, ...rest } = JSON.parse(Buffer.from(config ?? '', 'base64').toString());
  assert.notEqual(bearerToken, old);
  assert.equal(bearerToken, tokenIn(token));
  const account = await client.get(SERVICE_ACCOUNTS, 'manager', { namespace });
  const shown = JSON.parse((await send(url, { as: 'admin:login', path })).body.toString());
  const {
    uid: _,
    'service-account.uid': _uid,
    ...annotations
  } = Object.fromEntries(
    Object.entries(token.metadata?.annotations ?? {}).map(([name, value]) => [
      name.replace('kubernetes.io/', ''),
      value,
    ]),
  );
  const text = JSON.stringify({
    status: answer.status,
    body: answer.body.toString(),
    config: rest,
    tokens: tokens.length,
    generateName: token.metadata?.generateName,
    annotations,
    secrets: account['secrets'],
    info: { version: shown.serverVersion, status: shown.connectionState?.status },
  });
  return JSON.parse(
    text.replaceAll(token.metadata?.name ?? '', '<new>').replaceAll(namespace, '<namespace>'),
  );
}

test('replaces the token of a service account', needsCluster, async (t) => {
  const [theirs, ours] = [
    await rotate(t, 'srv-rotate-original', false),
    await rotate(t, 'srv-rotate-ours', true),
  ];
  assert.equal((ours as { status: number }).status, 200);
  assert.deepEqual(ours, theirs);
});
