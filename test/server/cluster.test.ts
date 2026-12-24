/** Clusters: the same answers and stored secrets as the original. */
import { test } from 'node:test';
import type { StoredAppState } from '../../src/cache/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import { secretOf } from '../settings/fake-source.ts';
import { type Answer, asEverybody, compareScene, type Scene, type Step } from './scene.ts';

const DEPLOYER = 'proj:guestbook:deployer';
const USERS = [undefined, 'admin:login', 'alice:login', DEPLOYER];
const IN_CLUSTER = 'https://kubernetes.default.svc';

const clusterOf = (secret: string, data: Record<string, string>, metadata: object = {}): KubernetesObject => {
  const object = secretOf(secret, data, { 'argocd.argoproj.io/secret-type': 'cluster' });
  return { ...object, metadata: { ...object.metadata, ...metadata } };
};

const objects = [
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'guestbook' },
    spec: {
      roles: [
        {
          name: 'deployer',
          policies: [`p, ${DEPLOYER}, clusters, *, guestbook/*, allow`],
          jwtTokens: [{ iat: 1_700_000_000, id: `id-of-${DEPLOYER}` }],
        },
      ],
    },
  },
  clusterOf('one', {
    name: 'one',
    server: '<one>',
    config: '{"bearerToken":"hidden","tlsClientConfig":{"insecure":true}}',
  }),
  clusterOf('two', {
    name: 'two',
    server: '<two>',
    project: 'guestbook',
    namespaces: 'a,b',
    clusterResources: 'true',
    shard: '1',
    config: JSON.stringify({
      username: 'user',
      password: 'hidden',
      tlsClientConfig: {
        insecure: false,
        serverName: 'x.example.com',
        keyData: 'aGlkZGVu',
        certData: 'Y2VydA==',
      },
      execProviderConfig: { command: 'aws', args: ['--secret'], env: { TOKEN: 'hidden' }, installHint: 'x' },
    }),
  }),
  clusterOf('twin', {
    name: 'twin',
    server: 'https://twin.example.com',
    config: '{"awsAuthConfig":{"clusterName":"twin","roleARN":"arn","profile":"p"}}',
  }),
  clusterOf('escaped', { name: 'a b/c', server: 'https://escaped.example.com', config: '{}' }),
  clusterOf('no-config', { name: 'broken', server: 'https://broken.example.com', config: 'nonsense' }),
];

const rbac = {
  'policy.csv': `p, alice, clusters, get, guestbook/*, allow
p, alice, clusters, create, guestbook/*, allow
p, alice, clusters, update, guestbook/*, allow
p, alice, clusters, delete, *, deny`,
};
const config = { 'accounts.alice': 'login' };
const encoded = encodeURIComponent;

const prepare = async (state: StoredAppState): Promise<void> => {
  await state.setClusterInfo('https://twin.example.com', {
    connectionState: { status: 'Failed', message: 'no route', attemptedAt: '2024-05-05T00:00:00Z' },
    serverVersion: '1.30',
    cacheInfo: { resourcesCount: 5, apisCount: 6, lastCacheSyncTime: '2024-05-05T00:00:00Z' },
    applicationsCount: 7,
    apiVersions: ['v1', 'apps/v1'],
  });
};

/** Two servers that answer for the clusters. */
async function startClusters(t: {
  after(clean: () => Promise<void>): void;
}): Promise<Record<string, string>> {
  const [one, two] = await Promise.all([FakeApiServer.start(), FakeApiServer.start()]);
  t.after(async () => {
    await one.close();
    await two.close();
  });
  return { '<one>': one.connection.server, '<two>': two.connection.server };
}

/**
 * The original lists the clusters in random order. Its messages name the DNS server and a timeout that we leave out.
 * How a DNS server refuses a name, and whether `localhost` is an IPv6 address, depends on the machine.
 */
const comparable = (answer: Answer): Answer => {
  const { items } = answer.body as { items?: { server: string }[] };
  items?.sort((a, b) => (a.server < b.server ? -1 : 1));
  const text = JSON.stringify(answer)
    .replaceAll('?timeout=32s', '')
    .replace(/(lookup \w+) on [\d.]+:53/g, '$1')
    .replaceAll('server misbehaving', 'no such host')
    .replaceAll('dial tcp [::1]:80', 'dial tcp 127.0.0.1:80');
  return JSON.parse(text);
};

test('clusters as different users', async (t) => {
  const places = await startClusters(t);
  const get = (id: string, query = ''): Step => ({ path: `/api/v1/clusters/${id}${query}` });
  const scene: Scene = {
    config,
    rbac,
    objects,
    places,
    prepare,
    steps: asEverybody(
      USERS,
      { path: '/api/v1/clusters' },
      { path: '/api/v1/clusters?name=one' },
      { path: '/api/v1/clusters?server=https://twin.example.com' },
      { path: '/api/v1/clusters?name=two&server=https://twin.example.com' },
      { path: '/api/v1/clusters?id.type=name&id.value=two' },
      { path: '/api/v1/clusters?id.type=name_escaped&id.value=a%2520b%252Fc' },
      { path: '/api/v1/clusters?id.type=name_escaped&id.value=%25zz' },
      { path: '/api/v1/clusters?id.value=https://twin.example.com' },
      { path: '/api/v1/clusters?name=missing' },
      get(encoded(IN_CLUSTER)),
      get(encoded('https://twin.example.com')),
      get(encoded('https://twin.example.com/')),
      get('two', '?id.type=name'),
      get('a%2520b%252Fc', '?id.type=name_escaped'),
      get('missing'),
      get('broken', '?id.type=name'),
      get('in-cluster', '?id.type=name'),
    ),
  };
  await compareScene(t, 'clusters', scene, comparable);
});

test('changes of clusters', async (t) => {
  const places = await startClusters(t);
  const post = (cluster: unknown, as = 'admin:login', query = ''): Step => ({
    as,
    method: 'POST',
    path: `/api/v1/clusters${query}`,
    body: cluster,
  });
  const put = (id: string, cluster: unknown, as = 'admin:login', query = ''): Step => ({
    as,
    method: 'PUT',
    path: `/api/v1/clusters/${id}${query}`,
    body: cluster,
  });
  const plain = { config: { tlsClientConfig: { insecure: false } } };
  const created = { server: '<one>/new', name: 'new', ...plain };
  const more = {
    ...created,
    namespaces: ['x', 'y'],
    clusterResources: true,
    labels: { a: 'b' },
    annotations: { c: 'd' },
    shard: 3,
    project: 'guestbook',
  };
  const scene: Scene = {
    config,
    rbac,
    objects,
    places: {
      ...places,
      '<one-id>': encoded(places['<one>'] ?? ''),
      '<two-id>': encoded(places['<two>'] ?? ''),
    },
    prepare,
    steps: [
      post(created, 'alice:login'),
      { method: 'POST', path: '/api/v1/clusters', body: created },
      post(created),
      post(created),
      post({ ...created, config: { bearerToken: 'x', tlsClientConfig: { insecure: false } } }),
      post(more),
      post(more, 'admin:login', '?upsert=true'),
      post({ ...more, server: '<two>/alice', name: 'alice' }, 'alice:login'),
      post({ ...more, server: '<two>/alice', name: 'alice' }, DEPLOYER),
      post({ ...more, server: '<two>/alice', name: 'alice', shard: 4 }, 'alice:login', '?upsert=true'),
      post({ server: '<one>/bad', config: { tlsClientConfig: { insecure: true, caData: 'aGVsbG8=' } } }),
      post({ server: 'nonsense', ...plain }),
      post({ server: '', ...plain }),
      post({}),
      { as: 'admin:login', path: '/api/v1/clusters' },
      put('<two-id>', { server: '<two>', name: 'renamed', project: 'guestbook', ...plain }, 'alice:login'),
      put('<two-id>', { server: '<two>', name: 'renamed', ...plain }, 'alice:login'),
      put(
        '<two-id>',
        { name: 'fields', ...plain, labels: { x: 'y' }, shard: 9 },
        'alice:login',
        '?updatedFields=name&updatedFields=labels',
      ),
      put('<two-id>', { project: 'other' }, 'alice:login', '?updatedFields=project'),
      put(
        '<two-id>',
        { namespaces: ['n'], annotations: { q: 'r' }, clusterResources: false },
        'admin:login',
        '?updatedFields=namespaces&updatedFields=annotations&updatedFields=clusterResources&updatedFields=unknown',
      ),
      put('fields', { project: 'other' }, 'admin:login', '?updatedFields=project&id.type=name'),
      put('missing', { name: 'x' }),
      put('<one-id>', { server: '<one>', name: 'one', ...plain }, 'alice:login'),
      put(encoded(IN_CLUSTER), { server: IN_CLUSTER, name: 'here', ...plain }, 'alice:login'),
      { as: 'admin:login', method: 'POST', path: '/api/v1/clusters/<two-id>/invalidate-cache' },
      { as: 'alice:login', method: 'POST', path: '/api/v1/clusters/<one-id>/invalidate-cache' },
      { as: 'alice:login', method: 'POST', path: '/api/v1/clusters/<one-id>/rotate-auth' },
      { as: 'admin:login', method: 'POST', path: '/api/v1/clusters/<two-id>/rotate-auth' },
      { as: 'admin:login', method: 'POST', path: '/api/v1/clusters/missing/rotate-auth' },
      { as: 'admin:login', method: 'POST', path: '/api/v1/clusters/one/rotate-auth?id.type=name' },
      { as: 'alice:login', method: 'DELETE', path: '/api/v1/clusters/<one-id>' },
      { as: 'admin:login', method: 'DELETE', path: '/api/v1/clusters/<one-id>' },
      { as: 'admin:login', method: 'DELETE', path: '/api/v1/clusters/<one-id>' },
      { as: 'admin:login', method: 'DELETE', path: '/api/v1/clusters/new?id.type=name' },
      { as: 'admin:login', method: 'DELETE', path: `/api/v1/clusters/${encoded(IN_CLUSTER)}` },
      { as: 'admin:login', path: '/api/v1/clusters' },
    ],
  };
  await compareScene(t, 'cluster-changes', scene, comparable);
});
