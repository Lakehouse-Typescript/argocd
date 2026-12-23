/** Port of gitops-engine/pkg/cache/cluster_test.go, and more about watches and failures, on a fake API server. */
import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import type { ClusterCache, ClusterCacheOptions } from '../../src/cluster/cache.ts';
import type { ResourcesFilter } from '../../src/controller/ports.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { startApi, startCache, until } from './support/cache.ts';
import type { FakeAnswer, FakeApiServer, RecordedRequest } from './support/fake-api-server.ts';
import {
  definition,
  deployment,
  infoOf,
  makeObject,
  ownedBy,
  pod1,
  replicaSet,
} from './support/guestbook.ts';

const APP = 'helm-guestbook';
const DEPLOYMENT_KEY = 'apps/Deployment/default/helm-guestbook';
const POD_KEY = '/Pod/default/helm-guestbook-pod-1';

const keysIn = (cache: ClusterCache, namespace: string): string[] =>
  [...cache.inNamespace(namespace).keys()].sort();

function childrenOf(cache: ClusterCache, name: string): string[] {
  const keys: string[] = [];
  const key = { group: 'apps', kind: 'ReplicaSet', namespace: 'default', name };
  cache.iterateHierarchy([key], (resource) => {
    keys.push(resource.key);
    return true;
  });
  return keys.slice(1).sort();
}

async function startSynced(
  t: TestContext,
  objects: KubernetesObject[],
  options: Partial<ClusterCacheOptions> = {},
): Promise<{ api: FakeApiServer; cache: ClusterCache }> {
  const api = await startApi(t, ...objects);
  const cache = startCache(t, api, options);
  await cache.ensureSynced();
  return { api, cache };
}

/** Records what `onResourceUpdated` gets: `+` for new, `~` for changed and `-` for removed objects. */
function recorder(): {
  updates: string[];
  onResourceUpdated: NonNullable<ClusterCacheOptions['onResourceUpdated']>;
} {
  const updates: string[] = [];
  return {
    updates,
    onResourceUpdated: (after, before) =>
      updates.push(`${!before ? '+' : after ? '~' : '-'}${after?.name ?? before?.name}`),
  };
}

const failure = (code: number, reason: string, message: string): FakeAnswer => ({
  status: code,
  body: { kind: 'Status', apiVersion: 'v1', status: 'Failure', code, reason, message },
});
const isList = ({ method, path, query }: RecordedRequest, name: string): boolean =>
  method === 'GET' && path.endsWith(`/${name}`) && query.get('watch') === null;
const isWatch = ({ path, query }: RecordedRequest, name: string): boolean =>
  path.endsWith(`/${name}`) && query.get('watch') !== null;

describe('sync', { concurrency: 8 }, () => {
  const inNamespace = (name: string, namespace: string): KubernetesObject =>
    makeObject('apps/v1', 'Deployment', name, { namespace });
  const two = [inNamespace('helm-guestbook1', 'default1'), inNamespace('helm-guestbook2', 'default2')];

  test('reads all objects', async (t) => {
    const { cache } = await startSynced(t, two);
    assert.deepEqual(keysIn(cache, 'default1'), ['apps/Deployment/default1/helm-guestbook1']);
    assert.deepEqual(keysIn(cache, 'default2'), ['apps/Deployment/default2/helm-guestbook2']);
    assert.deepEqual(keysIn(cache, ''), ['/Namespace//default', '/Namespace//kube-system']);
    assert.equal(cache.isNamespaced('apps', 'Deployment'), true);
    assert.equal(cache.isNamespaced('', 'Namespace'), false);
    assert.equal(cache.isNamespaced('example.com', 'Unknown'), undefined);
    const { resourcesCount, serverVersion, syncError, lastSyncTime, apisCount } = cache.status();
    assert.deepEqual([resourcesCount, serverVersion, syncError], [4, 'v1.37.4', undefined]);
    assert.ok(lastSyncTime instanceof Date && apisCount > 20);
  });

  test('reads some namespaces, and cluster-scoped objects only on demand', async (t) => {
    const { api, cache } = await startSynced(t, two, { namespaces: ['default1'] });
    assert.deepEqual(keysIn(cache, 'default1'), ['apps/Deployment/default1/helm-guestbook1']);
    assert.equal(cache.status().resourcesCount, 1);
    assert.equal(cache.isNamespaced('', 'Namespace'), false);

    cache.invalidate({ clusterResources: true });
    await cache.ensureSynced();
    assert.equal(cache.status().resourcesCount, 3);
    await until(() => api.watchCount('namespaces') === 1);
  });

  test('reads in pages, and everything again when the version of the pages has expired', async (t) => {
    const pods = Array.from({ length: 7 }, (_, index) => makeObject('v1', 'Pod', `pod-${index}`));
    const { api, cache } = await startSynced(t, pods, { settings: { listPageSize: 3 } });
    const requests = (): number => api.requests.filter((request) => isList(request, 'pods')).length;
    assert.equal(keysIn(cache, 'default').length, 7);
    assert.equal(requests(), 3);

    let expired = false;
    api.intercept = (request) => {
      if (!isList(request, 'pods') || request.query.get('continue') === null || expired) return undefined;
      expired = true;
      return failure(410, 'Expired', 'The provided continue parameter is too old');
    };
    cache.invalidate();
    await cache.ensureSynced();
    assert.equal(keysIn(cache, 'default').length, 7);
    assert.equal(requests(), 3 + 3);
  });

  test('leaves out excluded kinds and objects without the label', async (t) => {
    const filter: ResourcesFilter = {
      isExcludedResource: (group, kind) => group === '' && kind === 'Secret',
      getLabelSelector: (group, kind) => (group === '' && kind === 'Pod' ? 'foo=bar' : ''),
    };
    const objects = [
      makeObject('v1', 'Pod', 'matching', { labels: { foo: 'bar' } }),
      makeObject('v1', 'Pod', 'not-matching'),
      makeObject('v1', 'Secret', 'secret'),
    ];
    const { api, cache } = await startSynced(t, objects, { filter });
    assert.deepEqual(keysIn(cache, 'default'), ['/Pod/default/matching']);
    assert.equal(cache.isNamespaced('', 'Secret'), undefined);
    await until(() => api.watchCount('pods') === 1);
    api.put(makeObject('v1', 'Pod', 'other'));
    api.put(makeObject('v1', 'Pod', 'late', { labels: { foo: 'bar' } }));
    await until(() => cache.get('/Pod/default/late') !== undefined);
    assert.equal(cache.get('/Pod/default/other'), undefined);
  });

  test('reports the error of a failed sync for a while', async (t) => {
    const api = await startApi(t);
    api.intercept = (request) =>
      isList(request, 'pods') ? failure(500, 'InternalError', 'etcd is on fire') : undefined;
    const cache = startCache(t, api, { settings: { syncRetryMs: 300 } });
    const { server } = api.connection;
    const message = `failed to sync cluster ${server}: failed to load initial state of resource Pod: failed to list resources: etcd is on fire`;
    await assert.rejects(cache.ensureSynced(), { message });
    assert.equal(cache.status().syncError?.message, message);
    assert.equal(cache.status().apisCount > 0, true);
    api.intercept = undefined;
    const requests = api.requests.length;
    await assert.rejects(cache.ensureSynced(), { message });
    assert.equal(api.requests.length, requests);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await cache.ensureSynced();
    assert.equal(cache.status().syncError, undefined);
  });

  test('tries list requests again when that may help', async (t) => {
    const api = await startApi(t, pod1);
    let failures = 2;
    api.intercept = (request) =>
      isList(request, 'pods') && failures-- > 0 ? failure(500, 'InternalError', 'not now') : undefined;
    const cache = startCache(t, api, { settings: { listAttempts: 3 } });
    await cache.ensureSynced();
    assert.ok(cache.get(POD_KEY));
  });

  test('runs once for all who wait, and does not end when one of them gives up', async (t) => {
    const api = await startApi(t, pod1);
    const cache = startCache(t, api);
    const impatient = new AbortController();
    const waiting = [cache.ensureSynced(), cache.ensureSynced(), cache.ensureSynced(impatient.signal)];
    impatient.abort();
    const outcomes = await Promise.allSettled(waiting);
    assert.deepEqual(
      outcomes.map(({ status }) => status),
      ['fulfilled', 'fulfilled', 'rejected'],
    );
    assert.equal(api.requests.filter((request) => isList(request, 'pods')).length, 1);
  });

  test('starts again when the cache is invalidated in the middle', async (t) => {
    const api = await startApi(t, ...two);
    const cache = startCache(t, api);
    const waiting = cache.ensureSynced();
    await until(() => api.requests.some((request) => isList(request, 'deployments')));
    cache.invalidate({ namespaces: ['default2'] });
    await waiting;
    assert.equal(cache.status().resourcesCount, 1);
    assert.deepEqual(keysIn(cache, 'default2'), ['apps/Deployment/default2/helm-guestbook2']);
  });

  test('forgets objects that were removed in the meantime, and keeps the others visible while it runs', async (t) => {
    const { api, cache } = await startSynced(t, [pod1, replicaSet]);
    assert.deepEqual(childrenOf(cache, 'helm-guestbook-rs'), [POD_KEY]);
    cache.invalidate();
    api.remove('v1', 'Pod', 'default', 'helm-guestbook-pod-1');
    const sync = cache.ensureSynced();
    assert.ok(cache.get('apps/ReplicaSet/default/helm-guestbook-rs'));
    await sync;
    assert.deepEqual(childrenOf(cache, 'helm-guestbook-rs'), []);
    assert.deepEqual(keysIn(cache, 'default'), ['apps/ReplicaSet/default/helm-guestbook-rs']);
  });

  test('repeats after the resync time', async (t) => {
    const { api, cache } = await startSynced(t, [], { settings: { resyncMs: 50 } });
    const before = api.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await cache.ensureSynced();
    assert.ok(api.requests.length > before);
  });

  test('ends when the cache is closed', async (t) => {
    const { api, cache } = await startSynced(t, [pod1]);
    await until(() => api.watchCount() > 0);
    cache.close();
    await until(() => api.watchCount() === 0);
    await assert.rejects(cache.ensureSynced(), { code: 'ABORTED' });
  });
});

describe('permissions', { concurrency: 4 }, () => {
  /** The account may not list secrets, and pods only in the namespace `one`. */
  const restrict = (api: FakeApiServer, allowed: boolean): void => {
    api.intercept = (request) => {
      if (request.path.endsWith('/selfsubjectaccessreviews'))
        return { status: 201, body: { ...JSON.parse(request.body), status: { allowed } } };
      const isForbidden = isList(request, 'secrets') || isList(request, 'namespaces/two/pods');
      return isForbidden ? failure(403, 'Forbidden', 'secrets is forbidden') : undefined;
    };
  };

  test('fail the sync by default', async (t) => {
    const api = await startApi(t);
    restrict(api, false);
    const { server } = api.connection;
    await assert.rejects(startCache(t, api).ensureSynced(), {
      message: `failed to sync cluster ${server}: failed to load initial state of resource Secret: failed to list resources: secrets is forbidden`,
    });
  });

  test('leave out kinds that may not be listed', async (t) => {
    const pods = ['one', 'two'].map((namespace) => makeObject('v1', 'Pod', 'pod', { namespace }));
    const api = await startApi(t, ...pods);
    restrict(api, true);
    const cache = startCache(t, api, { respectRbac: 'normal', namespaces: ['one', 'two'] });
    await cache.ensureSynced();
    assert.equal(cache.isNamespaced('', 'Secret'), undefined);
    assert.equal(cache.isNamespaced('', 'Pod'), true);
    assert.deepEqual([keysIn(cache, 'one'), keysIn(cache, 'two')], [['/Pod/one/pod'], []]);
    assert.equal(
      api.requests.some(({ path }) => path.endsWith('/selfsubjectaccessreviews')),
      false,
    );
  });

  test('are asked for in strict mode', async (t) => {
    const api = await startApi(t);
    restrict(api, false);
    const cache = startCache(t, api, { respectRbac: 'strict' });
    await cache.ensureSynced();
    assert.equal(cache.isNamespaced('', 'Secret'), undefined);
    const review = api.requests.find(({ path }) => path.endsWith('/selfsubjectaccessreviews'));
    assert.deepEqual(JSON.parse(review?.body ?? '').spec, {
      resourceAttributes: { namespace: '*', verb: 'list', resource: 'secrets' },
    });

    restrict(api, true);
    cache.invalidate();
    await assert.rejects(cache.ensureSynced(), /failed to load initial state of resource Secret/);
  });
});

describe('watches', { concurrency: 8 }, () => {
  test('follow new, changed and removed objects', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const siblings: number[] = [];
    const { api, cache } = await startSynced(t, [pod1, replicaSet, deployment], {
      onResourceUpdated: (after, before, all) => {
        onResourceUpdated(after, before, all);
        siblings.push(all.size);
      },
    });
    assert.deepEqual(updates, []);
    const owners = [ownedBy('apps/v1', 'ReplicaSet', 'helm-guestbook-rs', '2')];
    await until(() => api.watchCount('pods') === 1);
    api.put(makeObject('v1', 'Pod', 'new', { uid: '5', owners }));
    await until(() => updates.length === 1);
    assert.deepEqual(childrenOf(cache, 'helm-guestbook-rs'), [POD_KEY, '/Pod/default/new']);
    api.put(makeObject('v1', 'Pod', 'new', { uid: '5' }));
    await until(() => updates.length === 2);
    assert.deepEqual(childrenOf(cache, 'helm-guestbook-rs'), [POD_KEY]);
    api.remove('v1', 'Pod', 'default', 'helm-guestbook-pod-1');
    await until(() => updates.length === 3);
    assert.deepEqual(updates, ['+new', '~new', '-helm-guestbook-pod-1']);
    assert.deepEqual(siblings, [4, 4, 3]);
  });

  test('ignore changed endpoints, but not new ones', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const events: string[] = [];
    const { api } = await startSynced(t, [makeObject('v1', 'Endpoints', 'old')], {
      onResourceUpdated,
      onEvent: ({ type, object }) => events.push(`${type} ${object.metadata?.name}`),
    });
    await until(() => api.watchCount('endpoints') === 1);
    api.put(makeObject('v1', 'Endpoints', 'old', { labels: { changed: 'true' } }));
    api.put(makeObject('v1', 'Endpoints', 'new'));
    await until(() => events.length === 2);
    assert.deepEqual(events, ['MODIFIED old', 'ADDED new']);
    assert.deepEqual(updates, ['+new']);
  });

  test('process events in batches', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const batches: number[] = [];
    const { api } = await startSynced(t, [], {
      settings: { batchEvents: true, eventIntervalMs: 200 },
      onResourceUpdated,
      onEventsProcessed: (duration, count) => batches.push(duration >= 0 ? count : -1),
    });
    await until(() => api.watchCount('pods') === 1);
    for (let index = 0; index < 20; index++) api.put(makeObject('v1', 'Pod', `pod-${index}`));
    await until(() => updates.length === 20);
    assert.deepEqual(batches, [20]);
  });

  test('that wait count for the live objects of an application', async (t) => {
    let received = 0;
    const { api, cache } = await startSynced(t, [pod1], {
      settings: { batchEvents: true, eventIntervalMs: 60_000 },
      onEvent: () => received++,
    });
    await until(() => api.watchCount('pods') === 1);
    const changed = { ...pod1, metadata: { ...pod1.metadata, labels: { changed: 'yes' } } };
    api.put(changed);
    await until(() => received === 1);
    const live = await cache.getManagedLiveObjects([changed], 'app');
    assert.deepEqual([...live.values()].map((object) => object.metadata?.labels), [{ changed: 'yes' }]); // biome-ignore format: short
  });

  test('go on after lost connections without listing again', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const { api } = await startSynced(t, [pod1], { onResourceUpdated });
    await until(() => api.watchCount('pods') === 1);
    const lists = (): number => api.requests.filter((request) => isList(request, 'pods')).length;
    api.dropConnections();
    api.put(makeObject('v1', 'Pod', 'late'));
    await until(() => updates.length === 1);
    assert.equal(lists(), 1);
  });

  test('list again when the server has forgotten the changes', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const same = makeObject('v1', 'Pod', 'same', { uid: '7' });
    const { api, cache } = await startSynced(t, [pod1, same, replicaSet], { onResourceUpdated });
    await until(() => api.watchCount('pods') === 1);
    let isDown = true;
    api.intercept = (request) =>
      isDown && isWatch(request, 'pods') ? failure(503, 'ServiceUnavailable', 'down') : undefined;
    api.dropConnections();
    api.put(makeObject('v1', 'Pod', 'late'));
    api.remove('v1', 'Pod', 'default', 'helm-guestbook-pod-1');
    api.compact();
    isDown = false;
    await until(() => updates.length === 2);
    assert.deepEqual(updates, ['+late', '-helm-guestbook-pod-1']);
    assert.deepEqual(childrenOf(cache, 'helm-guestbook-rs'), []);
    await until(() => api.watchCount('pods') === 1);
    api.remove('v1', 'Pod', 'default', 'late');
    await until(() => updates.length === 3);
  });

  test('only touch their own namespace when they list again', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const pods = ['one', 'two'].map((namespace) => makeObject('v1', 'Pod', `in-${namespace}`, { namespace }));
    const { api, cache } = await startSynced(t, pods, {
      onResourceUpdated,
      namespaces: ['one', 'two'],
      settings: { watchResyncMs: 200 },
    });
    // Watches that the server does not answer, so that only listing finds the change.
    api.intercept = (request) =>
      isWatch(request, 'pods') ? failure(500, 'InternalError', 'no watches today') : undefined;
    api.dropConnections();
    api.remove('v1', 'Pod', 'one', 'in-one');
    await until(() => updates.length === 1);
    assert.deepEqual(updates, ['-in-one']);
    assert.deepEqual(keysIn(cache, 'two'), ['/Pod/two/in-two']);
  });

  test('list again after the resync time', async (t) => {
    const { api } = await startSynced(t, [], { settings: { watchResyncMs: 100 } });
    const lists = (): number => api.requests.filter((request) => isList(request, 'pods')).length;
    await until(() => lists() >= 2);
  });

  test('do not start again after an invalidation', async (t) => {
    const { api, cache } = await startSynced(t, [pod1]);
    await until(() => api.watchCount('pods') === 1);
    cache.invalidate();
    await until(() => api.watchCount() === 0);
    const before = api.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(api.requests.length, before);
    await cache.ensureSynced();
    await until(() => api.watchCount('pods') === 1);
  });
});

describe('custom resources', { concurrency: 8 }, () => {
  const crd = definition('stable.example.com', 'crontabs', 'CronTab');
  const cronTab = makeObject('stable.example.com/v1', 'CronTab', 'test-crontab');
  const versionsOf = (cache: ClusterCache, kind: string): string[] =>
    cache.apiResources.filter((resource) => resource.kind === kind).map(({ version }) => version);

  test('are watched from their definition on until its removal', async (t) => {
    const { updates, onResourceUpdated } = recorder();
    const { api, cache } = await startSynced(t, [], { onResourceUpdated });
    await until(() => api.watchCount('customresourcedefinitions.apiextensions.k8s.io') === 1);
    api.put(crd);
    api.put(cronTab);
    await until(() => api.watchCount('crontabs.stable.example.com') === 1);
    await until(() => updates.includes('+test-crontab'));
    assert.equal(cache.isNamespaced('stable.example.com', 'CronTab'), true);
    assert.deepEqual(versionsOf(cache, 'CronTab'), ['v1']);
    await until(() => api.requests.filter(({ path }) => path === '/openapi/v2').length >= 2);

    const newer = definition('stable.example.com', 'crontabs', 'CronTab', ['v2', 'v1']);
    api.put(newer);
    await until(() => versionsOf(cache, 'CronTab').length === 2);

    api.remove('apiextensions.k8s.io/v1', 'CustomResourceDefinition', '', 'crontabs.stable.example.com');
    await until(() => cache.get('stable.example.com/CronTab/default/test-crontab') === undefined);
    await until(() => cache.isNamespaced('stable.example.com', 'CronTab') === undefined);
    assert.deepEqual(versionsOf(cache, 'CronTab'), []);
  });

  test('may be deleted while the cluster is read for the first time', async (t) => {
    const api = await startApi(t, crd, pod1);
    api.intercept = (request) => {
      if (isList(request, 'crontabs'))
        api.remove('apiextensions.k8s.io/v1', 'CustomResourceDefinition', '', 'crontabs.stable.example.com');
      return undefined;
    };
    const cache = startCache(t, api);
    await cache.ensureSynced();
    assert.ok(cache.get(POD_KEY));
    assert.equal(cache.isNamespaced('stable.example.com', 'CronTab'), undefined);
    api.intercept = undefined;
    api.put(crd);
    api.put(cronTab);
    await until(() => cache.get('stable.example.com/CronTab/default/test-crontab') !== undefined);
  });

  test('that the server has but cannot list yet fail the sync', async (t) => {
    const api = await startApi(t, crd);
    api.intercept = (request) =>
      isList(request, 'crontabs') ? failure(404, 'NotFound', 'not yet') : undefined;
    await assert.rejects(startCache(t, api).ensureSynced(), { code: 'NOT_FOUND', message: /not yet$/ });
  });

  test('come with one refresh when an operator brings many definitions', async (t) => {
    const { api } = await startSynced(t, []);
    await until(() => api.watchCount('customresourcedefinitions.apiextensions.k8s.io') === 1);
    const before = api.requests.filter(({ path }) => path === '/openapi/v2').length;
    for (let index = 0; index < 30; index++)
      api.put(definition('example.com', `kinds${index}`, `Kind${index}`));
    await until(() => api.watchCount('kinds29.example.com') === 1);
    await until(() => api.watchCount('kinds0.example.com') === 1);
    const refreshes = api.requests.filter(({ path }) => path === '/openapi/v2').length - before;
    assert.ok(refreshes <= 5, `${refreshes} refreshes`);
  });

  test('of an extension API server are found when it becomes available', async (t) => {
    const metrics = {
      group: 'metrics.example.com',
      version: 'v1',
      name: 'samples',
      kind: 'Sample',
      namespaced: true,
    };
    const { BUILT_IN_RESOURCES } = await import('./support/built-in-resources.ts');
    const { FakeApiServer } = await import('./support/fake-api-server.ts');
    const api = await FakeApiServer.start([...BUILT_IN_RESOURCES, metrics]);
    t.after(() => api.close());
    api.staleVersions.add('metrics.example.com/v1');
    const service = (conditions?: object[]): KubernetesObject =>
      makeObject('apiregistration.k8s.io/v1', 'APIService', 'v1.metrics.example.com', { namespace: '' }, {
        spec: { group: 'metrics.example.com', version: 'v1' },
        ...(conditions ? { status: { conditions } } : {}),
      } as KubernetesObject);
    const cache = startCache(t, api);
    await cache.ensureSynced();
    assert.equal(cache.isNamespaced('metrics.example.com', 'Sample'), undefined);
    await until(() => api.watchCount('apiservices.apiregistration.k8s.io') === 1);
    const schemas = (): number => api.requests.filter(({ path }) => path === '/openapi/v2').length;
    const before = schemas();
    api.put(service());
    api.put(service([]));
    api.put(service([{ type: 'Available', status: 'False' }]));
    api.put(service([{ type: 'SomethingElse', status: 'True' }]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(schemas(), before);
    api.put(service([{ type: 'Available', status: 'True' }]));
    // The discovery is a little late.
    await until(() => schemas() > before);
    api.staleVersions.clear();
    await until(() => api.watchCount('samples.metrics.example.com') === 1);
    assert.equal(cache.isNamespaced('metrics.example.com', 'Sample'), true);
  });
});

describe('getManagedLiveObjects', { concurrency: 8 }, () => {
  const target = (namespace?: string): KubernetesObject => ({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'helm-guestbook',
      labels: { app: 'helm-guestbook' },
      ...(namespace ? { namespace } : {}),
    },
  });
  const objects = [pod1, replicaSet, deployment];
  const stored = (api: FakeApiServer): Map<string, KubernetesObject | undefined> =>
    new Map([[DEPLOYMENT_KEY, api.get('apps/v1', 'Deployment', 'default', 'helm-guestbook')]]);

  for (const compressManifests of [false, true])
    test(`returns what the application tracks, compressed: ${compressManifests}`, async (t) => {
      const { api, cache } = await startSynced(t, objects, { compressManifests });
      assert.deepEqual(await cache.getManagedLiveObjects([target()], APP), stored(api));
      assert.deepEqual(await cache.getManagedLiveObjects([target('production')], APP), stored(api));
      assert.deepEqual(await cache.getManagedLiveObjects([], 'other'), new Map());
    });

  test('returns the counterpart of a target that is not tracked', async (t) => {
    const { api, cache } = await startSynced(t, objects);
    assert.deepEqual(await cache.getManagedLiveObjects([target('default')], 'other'), stored(api));
  });

  test('rejects targets outside of the managed namespaces', async (t) => {
    const { cache } = await startSynced(t, objects, { namespaces: ['default', 'production'] });
    await assert.rejects(cache.getManagedLiveObjects([target()], APP), {
      message: 'cluster level Deployment "helm-guestbook" can not be managed when in namespaced mode',
    });
    await cache.getManagedLiveObjects([target('production')], APP);
    await assert.rejects(cache.getManagedLiveObjects([target('develop')], APP), {
      message: 'namespace "develop" for Deployment "helm-guestbook" is not managed',
    });
    cache.invalidate({ clusterResources: true });
    await cache.ensureSynced();
    await cache.getManagedLiveObjects([target()], APP);
  });

  test('asks the server for objects without a kept manifest and for kinds that are not watched', async (t) => {
    const { api, cache } = await startSynced(t, [...objects, makeObject('v1', 'Secret', 'secret')], {
      describe: (object) => ({ info: infoOf(object), keepManifest: false }),
      filter: { isExcludedResource: (_group, kind) => kind === 'Secret', getLabelSelector: () => '' },
    });
    const secret = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'secret', namespace: 'default' } };
    const missing = { ...secret, metadata: { name: 'missing', namespace: 'default' } };
    const unknown = { ...secret, kind: 'ConfigMap' };
    const live = await cache.getManagedLiveObjects([target('default'), secret, missing, unknown], APP);
    assert.deepEqual(
      live,
      new Map([...stored(api), ['/Secret/default/secret', api.get('v1', 'Secret', 'default', 'secret')]]),
    );
    const reads = api.requests.filter(({ path }) => /\/(secrets|configmaps|deployments)\/./.test(path));
    assert.deepEqual(reads.map(({ path }) => path).sort(), [
      '/api/v1/namespaces/default/secrets/missing',
      '/api/v1/namespaces/default/secrets/secret',
      '/apis/apps/v1/namespaces/default/deployments/helm-guestbook',
    ]);
  });

  test('returns objects in the version of the target', async (t) => {
    const crd = definition('stable.example.com', 'crontabs', 'CronTab', ['v1', 'v2']);
    const cronTab = makeObject('stable.example.com/v1', 'CronTab', 'test-crontab');
    const { cache } = await startSynced(t, [crd, cronTab]);
    const [kept] = cache.inNamespace('default').values();
    for (const apiVersion of ['stable.example.com/v1', 'stable.example.com/v2']) {
      const live = await cache.getManagedLiveObjects([{ ...cronTab, apiVersion }], APP);
      assert.deepEqual(live.get('stable.example.com/CronTab/default/test-crontab'), {
        ...kept?.manifest,
        apiVersion,
      });
    }
  });
});
