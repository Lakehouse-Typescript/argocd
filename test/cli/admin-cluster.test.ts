/** `argocd admin cluster` and `argocd admin repo`. */
import { after, before, describe } from 'node:test';
import type { ClusterInfo } from '../../src/api/types.ts';
import { cacheOptionsFromEnv, openCache } from '../../src/cache/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { freePort, needsRedis, RedisServer } from '../cache/support.ts';
import { Random, SEED } from '../support/conformance.ts';
import { application, clusterSecret, configMap, withArgoCd } from './support/admin-world.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { withServiceAccountTokens } from './support/kube-tokens.ts';

const random = new Random(SEED);
type Cases = Record<string, Case>;
const cases: Cases = {};
const addTo =
  (all: Cases) =>
  (line: string | string[], more: Partial<Case> = {}): void => {
    const args = typeof line === 'string' ? line.split(' ') : line;
    all[`${Object.keys(all).length} admin ${args.join(' ')}`] = {
      args: ['admin', ...args],
      cluster: withArgoCd(),
      ...more,
    };
  };
const add = addTo(cases);

const IN_CLUSTER = 'https://kubernetes.default.svc';
const PRODUCTION = 'https://production.example.com';

const appIn = (name: string, destination: object, namespaces: readonly string[] = []): KubernetesObject =>
  application({
    metadata: { name, namespace: 'argocd' },
    spec: { project: 'default', destination },
    status: { resources: namespaces.map((namespace) => ({ kind: 'Pod', name: 'x', namespace })) },
  });
const manyApps = withArgoCd(
  appIn('a', { server: PRODUCTION, namespace: 'websites' }),
  appIn('b', { name: 'production', namespace: 'web' }, ['a', 'bb', 'ccc', 'dddd', 'eeeee', 'bb', '']),
  appIn('c', { server: IN_CLUSTER, namespace: 'c' }),
  clusterSecret(
    'staging',
    'https://staging.example.com',
    {},
    { namespaces: 'old, older', clusterResources: 'true' },
  ),
);
const lostApp = withArgoCd(appIn('lost', { name: 'nowhere', namespace: 'x' }));

// Namespaces

/** The original lists the namespaces in a random order. */
const edit = (output: string): string =>
  output.replace(/\[(.*?)\]/g, (_, names: string) => `[${names.split(' ').sort().join(' ')}]`);

for (const cluster of [withArgoCd(), manyApps, lostApp]) {
  add('cluster namespaces', { cluster, sortsOutput: true });
  add('cluster namespaces enable-namespaced-mode *', { cluster });
  add('cluster namespaces enable-namespaced-mode * --max-namespace-count 9', {
    cluster,
    edit,
    sortsOutput: true,
  });
  add('cluster namespaces disable-namespaced-mode *', { cluster });
}
add('cluster namespaces enable-namespaced-mode');
add('cluster namespaces disable-namespaced-mode');
for (const args of ['*production*', '*production* --cluster-resources', '*staging*', 'none'])
  add(`cluster namespaces enable-namespaced-mode ${args} --max-namespace-count 9 --dry-run=false`);
for (const args of ['*production*', '*staging*', 'none'])
  add(`cluster namespaces disable-namespaced-mode ${args} --dry-run=false`, { cluster: manyApps });

// Kubeconfig

const CA = Buffer.from('ca').toString('base64');
const CONFIGS: readonly object[] = [
  {},
  { bearerToken: 'token', tlsClientConfig: { insecure: true, serverName: 'k8s' } },
  { username: 'admin', password: 'secret', tlsClientConfig: { insecure: false, caData: CA } },
  { tlsClientConfig: { insecure: false, certData: CA, keyData: CA, caData: CA } },
  { proxyUrl: 'http://proxy.example.com' },
  { awsAuthConfig: { clusterName: 'web', roleARN: 'arn', profile: 'p' } },
  { awsAuthConfig: { clusterName: 'web' } },
  {
    execProviderConfig: {
      command: 'login',
      args: ['a', 'b'],
      env: { A: '1' },
      apiVersion: 'client.authentication.k8s.io/v1beta1',
      installHint: 'install it',
    },
  },
  { execProviderConfig: { command: 'login', provideClusterInfo: true, config: { a: 1 } } },
];
for (const config of CONFIGS)
  add('cluster kubeconfig https://one.example.com out.yaml', {
    cluster: withArgoCd(clusterSecret('one', 'https://one.example.com', config)),
    outputs: ['out.yaml'],
  });
add('cluster kubeconfig');
add('cluster kubeconfig a');
add('cluster kubeconfig a b c');
add('cluster kubeconfig production out.yaml', { outputs: ['out.yaml'] });
add('cluster kubeconfig https://none.example.com out.yaml', { outputs: ['out.yaml'] });
add(`cluster kubeconfig ${IN_CLUSTER} out.yaml`, { outputs: ['out.yaml'] });
add(`cluster kubeconfig ${PRODUCTION} missing/out.yaml`, { outputs: ['missing/out.yaml'] });
add(`cluster kubeconfig ${PRODUCTION} -`);

// Specifications

const TEST_KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- {name: test, cluster: {server: 'https://test.example.com', certificate-authority-data: Y2E=}}
- {name: insecure, cluster: {server: 'https://insecure.example.com', insecure-skip-tls-verify: true}}
contexts:
- {name: test, context: {cluster: test, user: test}}
- {name: insecure, context: {cluster: insecure, user: test}}
current-context: test
users:
- {name: test, user: {token: kube-token, client-certificate-data: Y2VydA==}}
`;

/** The original shows what its imitation of an API server has noted about the fields. */
const withoutFieldOwners = (output: string): string =>
  output
    .replace(/^ {2}managedFields:\n(?: {2}[ -].*\n)*/m, '')
    .replace(/^ {4}"managedFields": \[\n[\s\S]*?^ {4}\],?\n/m, '');
const spec = (args: string | string[], more: Partial<Case> = {}): void =>
  add(args, { edit: withoutFieldOwners, files: { '.kube/config': TEST_KUBECONFIG }, ...more });

const FLAGS: Pool = {
  label: ['a=b', 'c=d', 'broken'],
  annotation: ['a=b', 'c='],
  'in-cluster': [true],
  'aws-cluster-name': ['production'],
  'aws-role-arn': ['arn:aws:iam::1:role/x'],
  namespace: ['web', 'shop'],
  'cluster-resources': [true],
  name: ['other'],
  project: ['web'],
  shard: ['3', '0', '-1'],
  'exec-command': ['login'],
  'exec-command-args': ['a', 'b'],
  'exec-command-env': ['A=1', 'B=2'],
  'bearer-token': ['own-token'],
  output: ['yaml', 'json', 'wide'],
  'disable-compression': [true],
  'proxy-url': ['http://proxy.example.com'],
};
spec('cluster generate-spec');
spec('cluster generate-spec none');
spec('cluster generate-spec test');
spec('cluster generate-spec test extra');
spec('cluster generate-spec test --generate-bearer-token', {
  cluster: withServiceAccountTokens,
  files: {},
  edit: (output) => withoutFieldOwners(output).replace(/(name: cluster-127\.0\.0\.1)-\d+/, '$1'),
});
for (let i = 0; i < 40; i++)
  spec(['cluster', 'generate-spec', random.pick(['test', 'insecure']), ...randomFlags(random, FLAGS, 5)]);

// The original forgets the flags for GitHub apps, proxies and basic authentication.
const REPO_FLAGS: Pool = {
  type: ['git', 'helm', 'oci'],
  name: ['charts'],
  username: ['user'],
  password: ['pass'],
  'bearer-token': ['token'],
  project: ['web'],
  'insecure-ignore-host-key': [true],
  'insecure-skip-server-verification': [true],
  'enable-lfs': [true],
  'enable-oci': [true],
  'github-app-private-key-path': ['key.pem', 'missing.pem'],
  'ssh-private-key-path': ['key.pem', '{home}/missing.pem'],
  'tls-client-cert-path': ['cert.pem'],
  'tls-client-cert-key-path': ['key.pem'],
  output: ['yaml', 'json', 'wide'],
};
const URLS = [
  'https://git.example.com/apps.git',
  'git@git.example.com:apps.git',
  'ssh://git@git.example.com/apps.git',
  'oci://registry.example.com/charts',
  'https://charts.example.com',
  'not a url',
];
const files = { 'key.pem': 'KEY\n', 'cert.pem': 'CERT\n' };
spec('repo', { files });
spec('repo generate-spec', { files });
spec('repo generate-spec a b', { files });
for (let i = 0; i < 60; i++)
  spec(['repo', 'generate-spec', random.pick(URLS), ...randomFlags(random, REPO_FLAGS, 5)], { files });

compareWithOriginal('admin-cluster', cases);

// Statistics

const statistics: Cases = {};
const stat = addTo(statistics);
let redis: RedisServer | undefined;
const places = (): Record<string, string> => ({ '{redis}': redis?.address ?? '' });
const pod = (name: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    name,
    namespace: 'argocd',
    labels: { 'app.kubernetes.io/name': 'argocd-application-controller' },
  },
  spec: { containers: [] },
});
const lastly = clusterSecret('pinned', 'https://pinned.example.com', {}, { shard: '1' });
const controllers = withArgoCd(
  pod('a'),
  pod('b'),
  lastly,
  clusterSecret('staging', 'https://staging.example.com'),
  appIn('a', { server: PRODUCTION, namespace: 'web' }),
  appIn('b', { name: 'production', namespace: 'shop' }),
);
const roundRobin = withArgoCd(
  pod('a'),
  pod('b'),
  pod('c'),
  lastly,
  configMap('argocd-cmd-params-cm', { 'controller.sharding.algorithm': 'round-robin' }),
);
// The original has a warning for a cluster whose shard is too high.
for (const command of ['stats', 'shards'])
  for (const more of [
    '',
    ' --replicas 1',
    ' --replicas 3',
    ' --replicas 3 --sharding-method round-robin',
    ' --replicas 3 --sharding-method consistent-hashing',
    ' --replicas 3 --sharding-method other',
    ' --replicas 2 --shard 0',
    ' --redis-compress none',
  ])
    for (const cluster of more.endsWith(' 1')
      ? [withArgoCd(), lostApp]
      : [withArgoCd(), controllers, roundRobin, lostApp])
      stat(`cluster ${command} --port-forward-redis=false --redis {redis}${more}`, {
        cluster,
        places,
        sortsOutput: true,
        // The original shows empty rows for the clusters of other shards.
        edit: (output) => output.replace(/^ +0 +0 +0 +0 *\n/gm, ''),
      });

describe('with a cache', needsRedis, () => {
  before(async () => {
    const port = await freePort();
    redis = new RedisServer(port, ['--port', String(port), '--bind', '127.0.0.1', '--save', '']);
    await redis.start();
    const options = cacheOptionsFromEnv({});
    const { redis: connection } = options;
    const cache = await openCache({
      ...options,
      redis: connection && { ...connection, address: redis.address },
    });
    const info = (resourcesCount: number, applicationsCount: number): ClusterInfo => ({
      connectionState: { status: 'Successful', message: '', attemptedAt: null },
      serverVersion: '1.37',
      cacheInfo: { resourcesCount, apisCount: 5, lastCacheSyncTime: '2024-03-01T10:20:30Z' },
      applicationsCount,
    });
    await cache.appState.setClusterInfo(IN_CLUSTER, info(120, 3));
    await cache.appState.setClusterInfo(PRODUCTION, info(1005, 12));
    await cache.close();
  });
  after(() => redis?.stop());
  compareWithOriginal('admin-cluster-stats', statistics);
});
