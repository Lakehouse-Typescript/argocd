/** The writes of a sync against a fake API server: what the comparison on a real cluster cannot show. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type TestContext, test } from 'node:test';
import { cleanKubectlOutput, ResourceOperations } from '../../src/cluster/apply.ts';
import { KubeClient } from '../../src/cluster/client.ts';
import type { ClusterOperations } from '../../src/controller/ports.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import type { ApplyOptions } from '../../src/sync/types.ts';
import { startApi } from './support/cache.ts';
import type { FakeApiServer } from './support/fake-api-server.ts';
import { makeObject } from './support/guestbook.ts';

async function start(t: TestContext, ...objects: KubernetesObject[]) {
  const api = await startApi(t, ...objects);
  const client = new KubeClient(api.connection, { qps: 10_000, userAgent: 'argocd' });
  t.after(() => client.close());
  const operations: ClusterOperations = new ResourceOperations(client);
  return { api, operations };
}

const options = (changes: Partial<ApplyOptions> = {}): ApplyOptions => ({
  dryRun: 'none',
  force: false,
  validate: false,
  serverSide: false,
  manager: 'argocd-controller',
  ...changes,
});
const writes = (api: FakeApiServer): string[] =>
  api.requests.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`);

const RBAC = 'rbac.authorization.k8s.io/v1';
const rule = { apiGroups: [''], resources: ['pods'], verbs: ['get'] };
const configMap = (data: Record<string, unknown>): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'web', namespace: 'default' },
  data,
});

test('an object is created as it is', async (t) => {
  const { api, operations } = await start(t);
  const annotations = { 'kubectl.kubernetes.io/last-applied-configuration': 'mine' };
  const hook = makeObject('batch/v1', 'Job', 'hook', { annotations });
  const created = await operations.createObject(hook);
  assert.deepEqual(created, api.get('batch/v1', 'Job', 'default', 'hook'));
  assert.deepEqual(created.metadata?.annotations, annotations);
  await assert.rejects(operations.createObject(hook), {
    code: 'CONFLICT',
    reason: 'AlreadyExists',
    message: 'jobs.batch "hook" already exists',
  });
  // A namespace on an object of a cluster-wide kind does not matter.
  await operations.createObject({ ...makeObject(RBAC, 'ClusterRole', 'reader'), rules: [rule] });
  assert.deepEqual(writes(api), [
    'POST /apis/batch/v1/namespaces/default/jobs',
    'POST /apis/batch/v1/namespaces/default/jobs',
    'POST /apis/rbac.authorization.k8s.io/v1/clusterroles',
  ]);
  await assert.rejects(operations.createObject(makeObject('batch/v1', 'Unknown', 'a')), {
    code: 'NOT_FOUND',
    message: 'failed to get api resource: Unknown.batch "" not found',
  });
});

test('roles are reconciled only by client-side applies, and only in namespaces that exist', async (t) => {
  const { operations } = await start(t);
  const role = (kind: string): KubernetesObject => ({
    apiVersion: RBAC,
    kind,
    metadata: { name: 'reader', namespace: 'missing' },
    rules: [rule],
  });
  await assert.rejects(operations.apply(role('Role'), options()), {
    code: 'NOT_FOUND',
    message:
      'error running kubectl auth reconcile: error getting namespace missing: namespaces "missing" not found',
  });
  assert.match(
    await operations.apply(role('ClusterRole'), options()),
    /^clusterrole\S+\/reader reconciled\. reconciliation required create\n.*clusterrole\S+\/reader configured\. /s,
  );
  assert.equal(
    await operations.apply(role('Role'), options({ serverSide: true })),
    'role.rbac.authorization.k8s.io/reader serverside-applied',
  );
  assert.equal(
    await operations.replace(role('Role'), options()),
    'role.rbac.authorization.k8s.io/reader replaced',
  );
});

test('a dry run says what a server-side apply would leave, and changes nothing', async (t) => {
  const { api, operations } = await start(t, configMap({ a: '1' }));
  const before = api.get('v1', 'ConfigMap', 'default', 'web');
  const result = await operations.dryRunApply(configMap({ a: '2' }), 'argocd-controller');
  assert.deepEqual(result.data, { a: '2' });
  assert.deepEqual(
    result.metadata?.managedFields?.map(({ manager, operation }) => `${manager} ${operation}`),
    ['argocd-controller Apply'],
  );
  assert.deepEqual(api.get('v1', 'ConfigMap', 'default', 'web'), before);
  const [request] = api.requests.filter(({ method }) => method === 'PATCH');
  assert.equal(request?.query.get('dryRun'), 'All');
  assert.equal(request?.query.get('force'), 'true');
});

test('errors do not show the contents of secrets', async (t) => {
  const annotations = { 'kubectl.kubernetes.io/last-applied-configuration': '{"data": {"key": "b2xk"' };
  const secret = (metadata = {}, data = {}): KubernetesObject => ({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'login', namespace: 'default', ...metadata },
    data,
  });
  const { operations } = await start(t, secret({ annotations }, { key: 'bGl2ZQ==' }));
  const error = await operations
    .apply(secret({}, { key: 'bmV3' }), options())
    .catch((reason: unknown) => reason);
  assert.ok(error instanceof Error);
  assert.match(error.message, /creating patch with:\noriginal:\n\(hidden\)/);
  assert.doesNotMatch(error.message, /b2xk|bGl2ZQ|bmV3/);
});

const CSA = 'kubectl-client-side-apply';
const podOf = (manager: string, operation: 'Apply' | 'Update'): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    name: 'my-pod',
    namespace: 'default',
    labels: { app: 'web' },
    managedFields: [
      {
        manager,
        operation,
        apiVersion: 'v1',
        fieldsType: 'FieldsV1',
        fieldsV1: { 'f:metadata': { 'f:labels': { 'f:app': {} } } },
      },
    ],
  },
});
const managersOf = (api: FakeApiServer): string[] =>
  (api.get('v1', 'Pod', 'default', 'my-pod')?.metadata?.managedFields ?? []).map(
    ({ manager, operation }) => `${manager} ${operation}`,
  );

test('fields move from client-side to server-side apply only when there are some', async (t) => {
  const { api, operations } = await start(t, podOf('argocd-controller', 'Apply'));
  await operations.migrateFieldManager(podOf('', 'Apply'), CSA, 'argocd-controller');
  assert.deepEqual(writes(api), []);
  api.put(podOf(CSA, 'Update'));
  await operations.migrateFieldManager(podOf('', 'Apply'), CSA, 'argocd-controller');
  assert.deepEqual(managersOf(api), ['argocd-controller Apply']);
  await assert.rejects(
    operations.migrateFieldManager(makeObject('v1', 'Pod', 'missing'), CSA, 'argocd-controller'),
    { message: 'failed to get fresh object for CSA migration: pods "missing" not found' },
  );
});

test('the move is tried again when somebody else changes the object', async (t) => {
  const { api, operations } = await start(t, podOf(CSA, 'Update'));
  let patches = 0;
  api.intercept = ({ method }) => {
    if (method === 'PATCH' && ++patches === 1) api.put({ ...podOf(CSA, 'Update'), spec: { nodeName: 'a' } });
    return undefined;
  };
  await operations.migrateFieldManager(podOf('', 'Apply'), CSA, 'argocd-controller');
  assert.equal(patches, 2);
  assert.deepEqual(managersOf(api), ['argocd-controller Apply']);

  api.put(podOf(CSA, 'Update'));
  api.intercept = ({ method }) =>
    method === 'PATCH'
      ? { status: 409, body: { kind: 'Status', reason: 'Conflict', message: 'changed', code: 409 } }
      : undefined;
  await assert.rejects(operations.migrateFieldManager(podOf('', 'Apply'), CSA, 'argocd-controller'), {
    code: 'CONFLICT',
    message: 'changed',
  });
});

test('an aborted sync stops', async (t) => {
  const { api, operations } = await start(t);
  const abort = new AbortController();
  api.intercept = ({ method }) => {
    if (method === 'POST') abort.abort();
    return undefined;
  };
  await assert.rejects(operations.apply(configMap({}), options({ signal: abort.signal })), {
    code: 'ABORTED',
  });
});

test('messages of kubectl are shortened', () => {
  const file = new URL('../fixtures/cluster/kubectl-output.json', import.meta.url);
  const cases = JSON.parse(readFileSync(file, 'utf8')) as [string, string][];
  for (const [output, expected] of cases) assert.equal(cleanKubectlOutput(output), expected);
  assert.equal(cleanKubectlOutput('a map[b] c] d\nmap[ ] map[\n] map['), 'a  d\n map[\n] map[');
  // Must not take long.
  cleanKubectlOutput('map['.repeat(1_000_000));
});
