/** Port of controller/cache/cache_test.go on a fake API server. */
import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import type { Application, Cluster, ResourceNode, ResourceOverride } from '../../src/api/types.ts';
import { detailsOf } from '../../src/cluster/info.ts';
import {
  ClusterLiveState,
  type LiveStateOptions,
  type LiveStateSettings,
} from '../../src/cluster/live-state.ts';
import type { ObjectReference } from '../../src/cluster/resource.ts';
import { resourceNodeOf } from '../../src/cluster/resource-node.ts';
import type {
  ControllerSettings,
  LiveCluster,
  LiveState,
  ResourcesFilter,
} from '../../src/controller/ports.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { createLogger } from '../../src/log.ts';
import { startApi, until } from './support/cache.ts';
import type { FakeApiServer } from './support/fake-api-server.ts';
import {
  deployment,
  makeObject,
  makeResource,
  ownedBy,
  pod1,
  pod2,
  replicaSet,
} from './support/guestbook.ts';

const LABEL = 'app.kubernetes.io/instance';
const NO_FILTER: ResourcesFilter = { isExcludedResource: () => false, getLabelSelector: () => '' };

const overrideOf = (fields: Partial<ResourceOverride>): ResourceOverride => {
  const nothing = { jsonPointers: null, jqPathExpressions: null, managedFieldsManagers: null };
  return {
    HealthLua: '',
    UseOpenLibs: false,
    Actions: '',
    IgnoreDifferences: nothing,
    IgnoreResourceUpdates: nothing,
    KnownTypeFields: null,
    ...fields,
  };
};

const settingsWith = (changes: Partial<LiveStateSettings> = {}): LiveStateSettings => ({
  getAppInstanceLabelKey: () => LABEL,
  getTrackingMethod: () => 'label',
  getInstallationId: () => '',
  getResourceOverrides: () => new Map(),
  getResourcesFilter: () => NO_FILTER,
  getResourceCustomLabels: () => [],
  getRespectRbac: () => 'disabled',
  isIgnoreResourceUpdatesEnabled: () => false,
  getIgnoreResourceUpdatesOverrides: () => new Map(),
  isManifestCompressionEnabled: () => false,
  ...changes,
});

const clusterOf = (api: FakeApiServer, changes: Partial<Cluster> = {}): Cluster =>
  ({
    ...api.connection,
    name: 'test',
    connectionState: { status: '', message: '', attemptedAt: undefined },
    info: {
      connectionState: { status: '', message: '', attemptedAt: undefined },
      cacheInfo: {},
      applicationsCount: 0,
    },
    ...changes,
  }) as Cluster;

function startState(t: TestContext, options: Partial<LiveStateOptions> = {}): ClusterLiveState {
  const state = new ClusterLiveState({
    settings: settingsWith(),
    namespace: 'argocd',
    ...options,
    cache: { batchEvents: false, ...options.cache },
  });
  t.after(() => state.close());
  return state;
}

type Change = [changes: Record<string, boolean>, name: string];

/** A live state that has read the objects, and the changes it reports. */
async function startLive(
  t: TestContext,
  objects: KubernetesObject[],
  options: Partial<LiveStateOptions> = {},
): Promise<{ api: FakeApiServer; state: ClusterLiveState; live: LiveCluster; changes: Change[] }> {
  const api = await startApi(t, ...objects);
  const changes: Change[] = [];
  const state = startState(t, {
    onApplicationsChanged: (applications, { name }) => changes.push([Object.fromEntries(applications), name]),
    ...options,
  });
  const live = await state.getCluster(clusterOf(api));
  await until(() => api.watchCount('pods') === 1 && api.watchCount('deployments.apps') === 1);
  return { api, state, live, changes };
}

// Checked by the compiler: the controller can use the live state, and its settings have what the live state shares.
const _liveState: (state: ClusterLiveState) => LiveState = (state) => state;
const _settings: (settings: ControllerSettings) => Partial<LiveStateSettings> = (settings) => settings;

describe('LiveCluster', { concurrency: 8 }, () => {
  test('shows the objects of a namespace and what is below them', async (t) => {
    const { api, live } = await startLive(t, [deployment, replicaSet, pod1, pod2]);
    assert.equal(live.kubeVersion, 'v1.37.4');
    assert.ok(live.apiVersions.includes('apps/v1') && live.apiVersions.includes('apps/v1/Deployment'));
    assert.equal(live.apiVersions, live.apiVersions);
    assert.ok(live.types);
    assert.deepEqual([live.isNamespaced('', 'Pod'), live.isNamespaced('', 'Node')], [true, false]);
    assert.equal(live.isNamespaced('example.com', 'Unknown'), undefined);

    const top = live.getNamespaceTopLevelResources('default');
    assert.deepEqual([...top.keys()], ['apps/Deployment/default/helm-guestbook']);
    const nodes: [ResourceNode, string][] = [];
    const root = { group: 'apps', kind: 'Deployment', namespace: 'default', name: 'helm-guestbook' };
    live.iterateHierarchy([root], (node, instance) => {
      nodes.push([node, instance]);
      return true;
    });
    assert.equal(nodes.length, 4);
    assert.ok(nodes.every(([, instance]) => instance === 'helm-guestbook'));
    const { health, ...node } = nodes.find(([{ name }]) => name === 'helm-guestbook-pod-1')?.[0] ?? {};
    assert.equal(health?.status, 'Unknown');
    assert.deepEqual(node, {
      version: 'v1',
      kind: 'Pod',
      namespace: 'default',
      name: 'helm-guestbook-pod-1',
      uid: '1',
      parentRefs: [
        {
          group: 'apps',
          version: 'v1',
          kind: 'ReplicaSet',
          namespace: 'default',
          name: 'helm-guestbook-rs',
          uid: '2',
        },
      ],
      info: detailsOf(pod1).info,
      networkingInfo: {},
      resourceVersion: api.get('v1', 'Pod', 'default', 'helm-guestbook-pod-1')?.metadata?.resourceVersion,
      createdAt: '2018-09-20T06:47:27Z',
    });
  });

  test('returns the managed objects of an application, whose name can have a namespace', async (t) => {
    const other = makeObject('v1', 'ConfigMap', 'other', { labels: { [LABEL]: 'team_guestbook' } });
    const { live } = await startLive(t, [deployment, other]);
    const keysOf = async (name: string, namespace: string): Promise<string[]> => {
      const application = { metadata: { name, namespace } } as Application;
      return [...(await live.getManagedLiveObjects(application, [])).keys()];
    };
    assert.deepEqual(await keysOf('helm-guestbook', 'argocd'), ['apps/Deployment/default/helm-guestbook']);
    assert.deepEqual(await keysOf('guestbook', 'team'), ['/ConfigMap/default/other']);
    assert.deepEqual(await keysOf('guestbook', 'argocd'), []);
  });

  test('only logs the warnings about what an application writes', async (t) => {
    const api = await startApi(t, deployment);
    const headers = { Warning: '299 - "this is deprecated"' };
    api.intercept = ({ path, method }) => {
      if (path === '/apis/apps/v1/replicasets' && method === 'GET')
        return { status: 200, headers, body: { metadata: { resourceVersion: '1' }, items: [] } };
      return method === 'POST'
        ? { status: 201, headers, body: makeObject('apps/v1', 'Deployment', 'new') }
        : undefined;
    };
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => lines.push(line) });
    const live = await startState(t, { logger }).getCluster(clusterOf(api));
    const isWarning = (line: string): boolean => line.includes('this is deprecated');
    assert.equal(lines.some(isWarning), false);
    const app = { metadata: { name: 'guestbook' }, spec: {} } as Application;
    await live.operations(app).createObject(makeObject('apps/v1', 'Deployment', 'new'));
    assert.match(lines.find(isWarning) ?? '', /level=warning .*application=guestbook/);
  });

  test('sums up what pods request on each node', async (t) => {
    const node = (name: string): KubernetesObject =>
      makeObject('v1', 'Node', name, { namespace: '', labels: { zone: 'a', secret: 'b' } }, {
        status: {
          capacity: { cpu: '2', memory: '1Ki', pods: '110' },
          nodeInfo: { operatingSystem: 'linux', architecture: 'arm64' },
        },
      } as KubernetesObject);
    const pod = (name: string, nodeName: string, cpu: string, phase = 'Running'): KubernetesObject =>
      makeObject('v1', 'Pod', name, {}, {
        spec: {
          nodeName,
          containers: [{ name: 'main', image: 'busybox', resources: { requests: { cpu } } }],
        },
        status: { phase },
      } as KubernetesObject);
    const { live } = await startLive(t, [
      node('node-1'),
      node('node-2'),
      pod('ours', 'node-1', '100m'),
      pod('ours-done', 'node-1', '1', 'Succeeded'),
      pod('theirs', 'node-1', '500m'),
      pod('theirs-done', 'node-1', '1', 'Failed'),
      pod('elsewhere', 'node-2', '1'),
      pod('lost', 'node-3', '1'),
    ]);
    const ours = new Set(['ours', 'ours-done', 'lost'].map((name) => `/Pod/default/${name}`));
    assert.deepEqual(live.getHosts(ours, ['zone', 'missing']), [
      {
        name: 'node-1',
        systemInfo: {
          machineID: '',
          systemUUID: '',
          bootID: '',
          kernelVersion: '',
          osImage: '',
          containerRuntimeVersion: '',
          kubeletVersion: '',
          kubeProxyVersion: '',
          operatingSystem: 'linux',
          architecture: 'arm64',
        },
        resourcesInfo: [
          { resourceName: 'cpu', capacity: 2000, requestedByApp: 1100, requestedByNeighbors: 500 },
          { resourceName: 'memory', capacity: 1024_000 },
        ],
        labels: { zone: 'a' },
      },
    ]);
    assert.deepEqual(live.getHosts(new Set(), []), []);
  });

  test('writes on behalf of a service account', async (t) => {
    const [commands, requests]: [string[], string[]] = [[], []];
    const { api, live } = await startLive(t, [], {
      gate: async (command) => {
        commands.push(`${command} begins`);
        return () => commands.push(`${command} ends`);
      },
      onApplicationRequest: ({ metadata }, server, { method, path, statusCode }) => {
        assert.equal(server, live.server);
        requests.push(`${metadata.name}: ${method} ${path} ${statusCode}`);
      },
    });
    const application = { metadata: { name: 'web' } } as Application;
    const object = makeObject('v1', 'ConfigMap', 'new');
    const user = 'system:serviceaccount:default:deployer';
    await live.operations(application, user).create(object, { dryRun: 'none', validate: false });
    await live.operations(application).get({ group: '', version: 'v1', kind: 'ConfigMap' }, 'new', 'default');
    const path = '/api/v1/namespaces/default/configmaps';
    assert.deepEqual(requests, [`web: POST ${path} 201`, `web: GET ${path}/new 200`]);
    assert.deepEqual(commands, ['create begins', 'create ends']);
    const [read, create] = api.requests
      .filter(({ path }) => path.includes('/namespaces/default/configmaps'))
      .reverse();
    assert.equal(create?.headers['impersonate-user'], user);
    assert.equal(read?.headers['impersonate-user'], undefined);
    assert.match(create?.headers['user-agent'] ?? '', /^argocd-application-controller/);
  });
});

describe('resourceNodeOf', () => {
  const role = (name: string): KubernetesObject =>
    makeObject('rbac.authorization.k8s.io/v1', 'Role', name, {
      owners: [ownedBy('rbac.authorization.k8s.io/v1', 'ClusterRole', 'owner', 'uid')],
    });

  test('an owner that is not in the namespace is cluster-scoped', () => {
    const [child, sibling] = [makeResource(role('child')), makeResource(role('sibling'))];
    const { parentRefs } = resourceNodeOf(child, new Map([[sibling.key, sibling]]));
    const group = 'rbac.authorization.k8s.io';
    assert.deepEqual(parentRefs, [{ group, version: 'v1', kind: 'ClusterRole', name: 'owner', uid: 'uid' }]);
  });

  test('owners can have any version', () => {
    const versionOf = (apiVersion: string): object | undefined => {
      const owners = [ownedBy(apiVersion, 'Thing', 'owner')];
      return resourceNodeOf(makeResource(makeObject('v1', 'ConfigMap', 'a', { owners })), new Map())
        .parentRefs?.[0];
    };
    assert.deepEqual(versionOf('apps/v1'), { group: 'apps', version: 'v1', kind: 'Thing', name: 'owner' });
    assert.deepEqual(versionOf('custom-version'), {
      version: 'custom-version',
      kind: 'Thing',
      name: 'owner',
    });
    assert.deepEqual(versionOf(''), { kind: 'Thing', name: 'owner' });
  });
});

describe('onApplicationsChanged', { concurrency: 8 }, () => {
  const labelled = (name: string, application: string): KubernetesObject =>
    makeObject('v1', 'ConfigMap', name, { labels: { [LABEL]: application } });

  test('names the applications that an object belongs to, before and after', async (t) => {
    const { api, changes } = await startLive(t, [deployment, replicaSet]);
    await until(() => api.watchCount('configmaps') === 1);
    api.put(labelled('a', 'one'));
    api.put(labelled('a', 'two'));
    api.remove('v1', 'ConfigMap', 'default', 'a');
    await until(() => changes.length === 3);
    api.put(pod1);
    await until(() => changes.length === 4);
    api.put(makeObject('v1', 'Pod', 'orphan'));
    await until(() => changes.length === 5);
    assert.deepEqual(changes, [
      [{ one: true }, 'a'],
      [{ one: true, two: true }, 'a'],
      [{ two: true }, 'a'],
      [{ 'helm-guestbook': false }, 'helm-guestbook-pod-1'],
      [{}, 'orphan'],
    ]);
  });

  test('ignores endpoints', async (t) => {
    const service = makeObject('v1', 'Service', 'web', { labels: { [LABEL]: 'guestbook' } });
    const { api, changes } = await startLive(t, [service]);
    await until(() => api.watchCount('endpoints') === 1);
    api.put(makeObject('v1', 'Endpoints', 'web'));
    await until(() => changes.length === 1);
    assert.deepEqual(changes, [[{}, 'web']]);
  });

  test('names the applications that deploy a definition', async (t) => {
    const crd = (labels: Record<string, string>): KubernetesObject =>
      makeObject(
        'apiextensions.k8s.io/v1',
        'CustomResourceDefinition',
        'dummies.example.com',
        { namespace: '', labels },
        {
          spec: {
            group: 'example.com',
            names: { plural: 'dummies', kind: 'Dummy' },
            scope: 'Namespaced',
            versions: [],
          },
        } as KubernetesObject,
      );
    const asked: string[] = [];
    const { api, changes } = await startLive(t, [], {
      applicationsWithDefinition: (server, name) => {
        asked.push(server === api.connection.server ? name : server);
        return ['argocd/crd-app'];
      },
    });
    await until(() => api.watchCount('customresourcedefinitions.apiextensions.k8s.io') === 1);
    api.put(crd({}));
    api.put(crd({ [LABEL]: 'tracked' }));
    api.put(makeObject('v1', 'Namespace', 'dummies.example.com', { namespace: '' }));
    await until(() => changes.length === 3);
    assert.deepEqual(changes, [
      [{ 'argocd/crd-app': true }, 'dummies.example.com'],
      [{ tracked: true }, 'dummies.example.com'],
      [{}, 'dummies.example.com'],
    ]);
    assert.deepEqual(asked, ['dummies.example.com']);
  });

  test('does not tell about updates that only touch ignored fields', async (t) => {
    const IgnoreDifferences = {
      jsonPointers: ['/metadata/resourceVersion', '/data/ignored'],
      jqPathExpressions: null,
      managedFieldsManagers: null,
    };
    const configMap = (data: Record<string, string>): KubernetesObject =>
      makeObject('v1', 'ConfigMap', 'a', { labels: { [LABEL]: 'guestbook' } }, { data } as KubernetesObject);
    const { api, changes, live } = await startLive(t, [configMap({ ignored: '1', other: '1' })], {
      settings: settingsWith({
        isIgnoreResourceUpdatesEnabled: () => true,
        getIgnoreResourceUpdatesOverrides: () => new Map([['*/*', overrideOf({ IgnoreDifferences })]]),
      }),
    });
    await until(() => api.watchCount('configmaps') === 1);
    api.put(configMap({ ignored: '2', other: '1' }));
    api.put(configMap({ ignored: '2', other: '2' }));
    await until(() => changes.length === 1);
    const application = { metadata: { name: 'guestbook' } } as Application;
    const [object] = (await live.getManagedLiveObjects(application, [])).values();
    assert.deepEqual(object, api.get('v1', 'ConfigMap', 'default', 'a'));
  });

  test('gives a reference to the object', async (t) => {
    const references: ObjectReference[] = [];
    const { api } = await startLive(t, [], {
      onApplicationsChanged: (_, reference) => references.push(reference),
    });
    api.put(pod1);
    await until(() => references.length === 1);
    assert.deepEqual(references, [
      { apiVersion: 'v1', kind: 'Pod', namespace: 'default', name: 'helm-guestbook-pod-1', uid: '1' },
    ]);
  });
});

describe('changed clusters and settings', { concurrency: 8 }, () => {
  /** Number of times the cluster was read. */
  const syncs = (api: FakeApiServer): number =>
    api.requests.filter(({ path, query }) => path === '/api/v1/nodes' && query.get('watch') === null).length;

  test('a changed cluster is read again', async (t) => {
    const { api, state } = await startLive(t, [deployment]);
    state.updateCluster(clusterOf(api));
    assert.equal(syncs(api), 1);

    state.updateCluster(clusterOf(api, { namespaces: ['other'] }));
    assert.equal((await state.getCluster(clusterOf(api))).getNamespaceTopLevelResources('default').size, 0);

    const config = { ...api.connection.config, bearerToken: 'new-token' };
    state.updateCluster(clusterOf(api, { config }));
    const live = await state.getCluster(clusterOf(api));
    assert.equal(live.getNamespaceTopLevelResources('default').size, 1);
    assert.equal(syncs(api), 2);
    assert.equal(api.requests.at(-1)?.headers.authorization, 'Bearer new-token');

    const refreshRequestedAt = new Date(Date.now() + 1000).toISOString();
    state.updateCluster(clusterOf(api, { config, refreshRequestedAt }));
    await state.getCluster(clusterOf(api));
    assert.equal(syncs(api), 3);
  });

  test('clusters that nobody asked for are ignored', async (t) => {
    const api = await startApi(t);
    const state = startState(t);
    state.updateCluster(clusterOf(api));
    state.removeCluster(api.connection.server);
    assert.deepEqual([api.requests.length, state.statuses()], [0, []]);
  });

  test('clusters of other replicas are refused and dropped', async (t) => {
    const api = await startApi(t);
    let isManaged = true;
    const state = startState(t, { isManagedCluster: () => isManaged });
    await state.getCluster(clusterOf(api));
    assert.equal(state.statuses()[0]?.server, api.connection.server);
    isManaged = false;
    state.updateCluster(clusterOf(api));
    assert.deepEqual(state.statuses(), []);
    await assert.rejects(state.getCluster(clusterOf(api)), {
      message: `error getting cluster: controller is configured to ignore cluster ${api.connection.server}`,
    });
    await until(() => api.watchCount() === 0);
  });

  test('a removed cluster is not watched any more', async (t) => {
    const { api, state } = await startLive(t, []);
    state.removeCluster(api.connection.server);
    await until(() => api.watchCount() === 0);
  });

  test('only settings that matter make the caches start again', async (t) => {
    let labelKey = LABEL;
    let filter = NO_FILTER;
    const { api, state } = await startLive(t, [deployment], {
      settings: settingsWith({
        getAppInstanceLabelKey: () => labelKey,
        getResourceOverrides: () => new Map([['apps/Deployment', overrideOf({ HealthLua: 'return {}' })]]),
        getResourcesFilter: () => filter,
      }),
    });
    state.settingsChanged();
    await state.getCluster(clusterOf(api));
    assert.equal(syncs(api), 1);
    labelKey = 'other';
    state.settingsChanged();
    const live = await state.getCluster(clusterOf(api));
    assert.equal(syncs(api), 2);
    const application = { metadata: { name: 'helm-guestbook' } } as Application;
    assert.equal((await live.getManagedLiveObjects(application, [])).size, 0);
    filter = { ...NO_FILTER, isExcludedResource: (_, kind) => kind === 'Deployment' };
    state.settingsChanged();
    await state.getCluster(clusterOf(api));
    assert.equal(live.isNamespaced('apps', 'Deployment'), undefined);
  });

  test('errors do not show credentials', async (t) => {
    const api = await startApi(t);
    api.intercept = () => ({
      status: 401,
      body: { kind: 'Status', status: 'Failure', code: 401, reason: 'Unauthorized', message: 'Unauthorized' },
    });
    const config = { ...api.connection.config, username: 'admin', password: 'secret-password' };
    await assert.rejects(startState(t).getCluster(clusterOf(api, { config })), (error: Error) => {
      assert.equal(
        error.message,
        'error synchronizing cache state : failed to get server version: failed to get server version: Unauthorized',
      );
      return true;
    });
  });
});
