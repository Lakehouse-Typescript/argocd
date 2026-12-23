import type { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { withServiceAccountTokens as withTokens } from './support/kube-tokens.ts';
import { Failure } from './support/scripted-server.ts';
import { notFound } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};

const clusters = [
  {
    server: 'https://production.example.com',
    name: 'production',
    project: 'web',
    namespaces: ['web', 'default'],
    labels: { env: 'production' },
    annotations: { owner: 'web' },
    shard: 1,
    config: {
      username: 'admin',
      disableCompression: true,
      proxyUrl: 'http://proxy.example.com',
      awsAuthConfig: { clusterName: 'production' },
      tlsClientConfig: { insecure: true, serverName: 'k8s', certData: 'Y2VydA==', caData: 'Y2E=' },
    },
    info: {
      serverVersion: '1.31',
      applicationsCount: 5,
      connectionState: { status: 'Successful', message: 'ok', attemptedAt: '2024-03-01T10:20:30Z' },
      cacheInfo: { resourcesCount: 10, apisCount: 3, lastCacheSyncTime: '2024-03-01T10:20:30Z' },
      apiVersions: ['v1'],
    },
  },
  {
    server: 'https://kubernetes.default.svc',
    name: 'test',
    config: { bearerToken: 'x', tlsClientConfig: { insecure: false } },
    info: { applicationsCount: 0, connectionState: { status: 'Unknown', message: '', attemptedAt: null } },
  },
  { server: 'https://bare.example.com', name: '', config: { tlsClientConfig: {} }, info: {} },
];
const find = ({ name, server }: Record<string, unknown>) =>
  clusters.find((cluster) => (server ? cluster.server === server : cluster.name === name)) ??
  notFound('cluster', name || server);
const answers = {
  'ClusterService/List': { items: clusters },
  'ClusterService/Get': find,
  'ClusterService/Delete': {},
  'ClusterService/RotateAuth': {},
  'ClusterService/Create': (request: Record<string, unknown>) => Object(request['cluster']),
  'ClusterService/Update': ({ id }: Record<string, unknown>) =>
    Object(id).value === 'secret' ? new Failure('PermissionDenied', 'permission denied') : Object({}),
};

const add = (args: string | string[], more: Partial<Case> = {}): void => {
  const list = typeof args === 'string' ? args.split(' ') : args;
  cases[`${Object.keys(cases).length} ${list.join(' ')}`] = { args: list, answers, ...more };
};

for (const args of [
  'cluster',
  'cluster list',
  'cluster list -o json',
  'cluster list -o yaml',
  'cluster list -o server',
  'cluster list -o xml',
  'cluster get',
  'cluster get production',
  'cluster get production -o json',
  'cluster get production -o wide',
  'cluster get test https://production.example.com',
  'cluster get test https://bare.example.com -o wide',
  'cluster get test https://bare.example.com -o server',
  'cluster get test -o xml',
  'cluster get none',
  'cluster rotate-auth',
  'cluster rotate-auth production',
  'cluster rotate-auth https://production.example.com',
  'cluster set',
  'cluster set production',
  'cluster set production --name other',
  'cluster set production --namespace *',
  'cluster set production --namespace a --namespace b --label x=y --label z= --annotation a=b',
  'cluster set production --label x',
  'cluster set production --name=',
  'cluster set secret --name x',
  'cluster rm',
])
  add(args);
add('cluster list', { answers: { 'ClusterService/List': {} } });

const SECRET = 'argocd-manager-long-lived-token';
const ACCOUNT = { apiVersion: 'v1', kind: 'ServiceAccount' };
const RBAC = { apiVersion: 'rbac.authorization.k8s.io/v1' };

/** Kubernetes puts the token into the secret. */
const withEverything = (api: FakeApiServer): void => {
  withTokens(api);
  const metadata = { name: 'argocd-manager', namespace: 'kube-system' };
  api.put({ ...ACCOUNT, metadata });
  api.put({ apiVersion: 'v1', kind: 'Secret', metadata: { name: SECRET, namespace: 'kube-system' } });
  api.put({ ...RBAC, kind: 'ClusterRole', metadata: { name: 'argocd-manager-role' } });
  api.put({ ...RBAC, kind: 'ClusterRoleBinding', metadata: { name: 'argocd-manager-role-binding' } });
  api.put({ ...RBAC, kind: 'Role', metadata: { name: 'argocd-manager-role', namespace: 'web' } });
};
const refusing =
  (part: string) =>
  (api: FakeApiServer): void => {
    withTokens(api);
    const answer = api.intercept;
    api.intercept = (request) =>
      request.path.includes(part)
        ? {
            status: 403,
            body: {
              kind: 'Status',
              status: 'Failure',
              reason: 'Forbidden',
              message: `no ${part}`,
              code: 403,
            },
          }
        : answer?.(request);
  };
const published =
  (data: Record<string, string>) =>
  (api: FakeApiServer): void => {
    withTokens(api);
    const metadata = { name: 'cluster-info', namespace: 'kube-public' };
    api.put({ apiVersion: 'v1', kind: 'ConfigMap', metadata, data });
  };

const KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- {name: test, cluster: {server: '{kube}'}}
- {name: proxy, cluster: {server: '{kube}', proxy-url: 'http://127.0.0.1:1', disable-compression: true}}
- {name: insecure, cluster: {server: '{kube}', insecure-skip-tls-verify: true, tls-server-name: k8s}}
contexts:
- {name: test, context: {cluster: test, user: test}}
- {name: insecure, context: {cluster: insecure, user: test}}
- {name: proxy, context: {cluster: proxy, user: test}}
- {name: lost, context: {cluster: lost, user: test}}
- {name: nobody, context: {cluster: test, user: nobody}}
current-context: test
users:
- {name: test, user: {token: kube-token}}
`;
const files = {
  '.kube/config': KUBECONFIG,
  'other.yaml': KUBECONFIG.replaceAll('name: test', 'name: other'),
};

for (const args of [
  'cluster add',
  'cluster add --kubeconfig other.yaml',
  'cluster add none',
  'cluster add lost',
  'cluster add nobody',
  'cluster add test',
  'cluster add test --in-cluster',
  'cluster add test --in-cluster --cluster-endpoint internal',
  'cluster add test --cluster-endpoint internal',
  'cluster add test --cluster-endpoint kubeconfig',
  'cluster add test --cluster-endpoint kube-public',
  'cluster add other --kubeconfig other.yaml',
  'cluster add insecure',
  'cluster add proxy --aws-cluster-name x --server-proxy-url=',
  'cluster add test --service-account deployer --system-namespace argocd',
  'cluster add test --proxy-url ftp://proxy.example.com --exec-command x',
  'cluster add test --proxy-url socks5://proxy.example.com --exec-command x',
  'cluster add test --server-proxy-url ftp://proxy.example.com --exec-command x',
  'cluster add test --server-proxy-url http://proxy.example.com --exec-command x',
])
  add(args, { cluster: withTokens, files });

add('cluster add test', { cluster: withEverything });
add('cluster add test --namespace web --namespace shop --cluster-resources', { cluster: withEverything });
for (const part of ['serviceaccounts', 'clusterroles', 'clusterrolebindings', 'secrets'])
  add(['cluster', 'add', 'test', '--name', part], { cluster: refusing(part) });
add('cluster add test --namespace web', { cluster: refusing('/roles') });
for (const data of [
  { other: 'x' },
  { kubeconfig: 'clusters: []' },
  { kubeconfig: 'clusters: [' },
  {
    kubeconfig:
      'clusters: [{cluster: {server: https://public.example.com, certificate-authority-data: Y2E=}}]',
  },
  { kubeconfig: 'clusters: [{cluster: {}}]' },
])
  add('cluster add test --cluster-endpoint kube-public', { cluster: published(data) });

const FLAGS: Pool = {
  upsert: [true],
  yes: [true],
  label: ['a=b', 'broken'],
  annotation: ['a=b', 'c='],
  'in-cluster': [true],
  'aws-cluster-name': ['production'],
  'aws-role-arn': ['arn:aws:iam::1:role/x'],
  'aws-profile': ['web'],
  namespace: ['web', 'shop'],
  'cluster-resources': [true],
  name: ['other'],
  project: ['web'],
  shard: ['3', '0', '-1'],
  'exec-command': ['login'],
  'exec-command-args': ['a', 'b'],
  'exec-command-env': ['A=1', 'B=2'],
  'exec-command-api-version': ['v1'],
  'exec-command-install-hint': ['install it'],
  'disable-compression': [true],
};
for (let i = 0; i < 60; i++)
  add(['cluster', 'add', 'test', ...randomFlags(random, FLAGS, 6)], { cluster: withTokens });

for (const input of ['y\n', 'n\n', 'a\n']) {
  add('cluster rm test', { cluster: withEverything, input });
  add('cluster rm https://kubernetes.default.svc', { cluster: withTokens, input });
  add('cluster rm test test', { cluster: withEverything, input: input === 'a\n' ? 'a\n' : '' });
}
add('cluster rm test -y', { cluster: withEverything });
add('cluster rm test -y', { cluster: refusing('clusterroles') });
add('cluster rm production --yes', { cluster: withEverything });

compareWithOriginal('cluster', cases);
