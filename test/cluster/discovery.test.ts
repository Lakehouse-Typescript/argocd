/** Discovery in both forms, against a fake API server; with the tests of gitops-engine for these functions. */
import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import { KubeClient } from '../../src/cluster/client.ts';
import { apiVersionStrings, Discovery } from '../../src/cluster/discovery.ts';
import type { ResourcesFilter } from '../../src/controller/ports.ts';
import { parseApiVersion } from '../../src/kube/types.ts';
import type { ApiResource } from '../../src/sync/types.ts';
import { BUILT_IN_RESOURCES, type FakeResource } from './support/built-in-resources.ts';
import { FakeApiServer } from './support/fake-api-server.ts';
import { definition } from './support/guestbook.ts';

async function start(t: TestContext, resources?: readonly FakeResource[]) {
  const api = await FakeApiServer.start(resources);
  const client = new KubeClient(api.connection, { qps: 10_000 });
  t.after(async () => {
    client.close();
    await api.close();
  });
  return { api, discovery: new Discovery(client) };
}

const gvk = (apiVersion: string, kind: string) => ({ ...parseApiVersion(apiVersion), kind });
const describeAll = (resources: readonly ApiResource[]): string[] =>
  resources.map(({ group, version, name }) => `${group}/${version}/${name}`).sort();

test('the server version comes without the suffixes of vendors', async (t) => {
  const { api, discovery } = await start(t);
  const versions = [
    ['v1.34.0', 'v1.34.0'],
    ['v1.30.11+IKS', 'v1.30.11'],
    ['v1.30.0-gke.100', 'v1.30.0'],
    ['1.30', 'v1.30'],
  ] as const;
  for (const [gitVersion, expected] of versions) {
    api.gitVersion = gitVersion;
    assert.equal(await discovery.kubeVersion(), expected);
  }
  api.gitVersion = 'latest';
  await assert.rejects(discovery.kubeVersion(), {
    message: 'failed to parse server version: could not parse "latest" as version',
  });
  api.intercept = () => ({ status: 500 });
  await assert.rejects(discovery.kubeVersion(), { message: /^failed to get server version: / });
});

describe('resourceFor', () => {
  const common = { group: 'test.argoproj.io', version: 'v1alpha1', namespaced: true };
  const verbs = ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'];
  const resources: FakeResource[] = [
    ...BUILT_IN_RESOURCES,
    { ...common, name: 'testallverbs', kind: 'TestAllVerbs', verbs },
    { ...common, name: 'testsomeverbs', kind: 'TestSomeVerbs', verbs: ['get', 'list'] },
  ];
  const find = (discovery: Discovery, kind: string, verb: string): Promise<ApiResource> =>
    discovery.resourceFor(gvk('test.argoproj.io/v1alpha1', kind), verb);

  test('finds kinds by their verbs', async (t) => {
    const { discovery } = await start(t, resources);
    for (const verb of verbs)
      assert.equal((await find(discovery, 'TestAllVerbs', verb)).name, 'testallverbs');
    for (const verb of ['get', 'list'])
      assert.equal((await find(discovery, 'TestSomeVerbs', verb)).name, 'testsomeverbs');
    await assert.rejects(find(discovery, 'TestSomeVerbs', 'patch'), {
      statusCode: 405,
      reason: 'MethodNotAllowed',
      message: 'patch is not supported on resources of kind "TestSomeVerbs.test.argoproj.io"',
    });
    for (const verb of verbs)
      await assert.rejects(find(discovery, 'TestNonExisting', verb), {
        code: 'NOT_FOUND',
        reason: 'NotFound',
        message: 'TestNonExisting.test.argoproj.io "" not found',
      });
  });

  test('remembers what it found, but sees new kinds at once', async (t) => {
    const { api, discovery } = await start(t);
    await Promise.all(Array.from({ length: 5 }, () => discovery.resourceFor(gvk('v1', 'Pod'))));
    await discovery.resourceFor(gvk('v1', 'Pod'));
    assert.ok(api.requests.length <= 5);
    const before = api.requests.length;
    await discovery.resourceFor(gvk('v1', 'Secret'));
    assert.equal(api.requests.length, before);

    const guestbook = gvk('example.com/v1', 'Guestbook');
    await assert.rejects(discovery.resourceFor(guestbook), {
      code: 'NOT_FOUND',
      message:
        'failed to discover server resources for group version example.com/v1: the server could not find the requested resource',
    });
    api.put(definition('example.com', 'guestbooks', 'Guestbook'));
    assert.equal((await discovery.resourceFor(guestbook)).name, 'guestbooks');
  });
});

describe('watchableResources', () => {
  const resource = (group: string, version: string, name: string, kind: string, verbs?: string[]) => ({
    group,
    version,
    name,
    kind,
    namespaced: true,
    ...(verbs ? { verbs } : {}),
  });
  // The first version of a group is the preferred one.
  const resources: FakeResource[] = [
    { ...resource('', 'v1', 'pods', 'Pod'), hasStatus: true },
    resource('', 'v1', 'bindings', 'Binding', ['create']),
    resource('example.com', 'v2', 'news', 'New'),
    resource('example.com', 'v1', 'news', 'New'),
    resource('example.com', 'v1', 'olds', 'Old'),
    resource('metrics.example.com', 'v1', 'metrics', 'Metric'),
    resource('secret.example.com', 'v1', 'hiddens', 'Hidden'),
  ];
  for (const aggregated of [true, false]) {
    test(`works with ${aggregated ? 'aggregated' : 'legacy'} discovery`, async (t) => {
      const { api, discovery } = await start(t, [
        ...BUILT_IN_RESOURCES.filter((it) => it.kind === 'Namespace'),
        ...resources,
      ]);
      api.aggregatedDiscovery = aggregated;
      const all = await discovery.watchableResources({ preferred: false });
      assert.deepEqual(describeAll(all), [
        '/v1/namespaces',
        '/v1/pods',
        'example.com/v1/news',
        'example.com/v1/olds',
        'example.com/v2/news',
        'metrics.example.com/v1/metrics',
        'secret.example.com/v1/hiddens',
      ]);
      assert.equal(api.requests.length, aggregated ? 2 : 7);

      const filter: ResourcesFilter = {
        isExcludedResource: (group) => group === 'secret.example.com',
        getLabelSelector: (_group, kind) => (kind === 'Pod' ? 'app=web' : ''),
      };
      const preferred = await discovery.watchableResources({ preferred: true, filter });
      assert.deepEqual(describeAll(preferred), [
        '/v1/namespaces',
        '/v1/pods',
        'example.com/v1/olds',
        'example.com/v2/news',
        'metrics.example.com/v1/metrics',
      ]);
      assert.equal(preferred.find(({ kind }) => kind === 'Pod')?.labelSelector, 'app=web');

      // A broken extension API server hides only its own kinds.
      api.staleVersions.add('metrics.example.com/v1');
      const rest = await discovery.watchableResources({ preferred: true });
      assert.equal(
        rest.some(({ kind }) => kind === 'Metric'),
        false,
      );
      const failed = (await discovery.groupVersions()).filter(({ error }) => error !== undefined);
      assert.deepEqual(
        failed.map(({ group }) => group),
        ['metrics.example.com'],
      );
    });
  }

  test('fails when nothing can be found', async (t) => {
    const { api, discovery } = await start(t);
    api.intercept = () => ({ status: 503, body: 'down' });
    await assert.rejects(discovery.watchableResources({ preferred: true }), {
      message:
        'failed to discover server resources, zero resources returned: the server is currently unable to handle the request',
    });
  });
});

test('Helm gets the versions with and without kinds', () => {
  const kinds = [gvk('v1', 'Pod'), gvk('v1', 'Secret'), gvk('apps/v1', 'Deployment'), gvk('v1', 'Pod')];
  assert.deepEqual(apiVersionStrings(kinds, false).sort(), ['apps/v1', 'v1']);
  assert.deepEqual(apiVersionStrings(kinds, true).sort(), [
    'apps/v1',
    'apps/v1/Deployment',
    'v1',
    'v1/Pod',
    'v1/Secret',
  ]);
});
