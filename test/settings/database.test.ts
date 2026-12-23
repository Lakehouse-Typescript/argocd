/** Random operations on clusters, repositories, credentials, certificates and keys, compared with the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Cluster, ClusterConfig, RepoCreds, Repository } from '../../src/api/types.ts';
import type { JsonObject } from '../../src/json/index.ts';
import { clusterIdentityHash } from '../../src/settings/cluster-secrets.ts';
import { sanitizedCluster, sanitizedRepository } from '../../src/settings/sanitized.ts';
import { clusterSecretName } from '../../src/settings/secret-names.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { compareDatabases, ORACLE, type Step, TYPE } from './database-steps.ts';
import { compact } from './recorded.ts';

const random = new Random(SEED);

/** Leaves some of the fields out. */
const part = <T extends object>(fields: T, share = 0.5): Partial<T> =>
  Object.fromEntries(Object.entries(fields).filter(() => random.chance(share))) as Partial<T>;

const FLAG = ['true', 'false', '', 'yes', '1'];
const INTEGER = ['5', '0', '-1', '', 'x', '010'];

// ---------------------------------------------------------------------------------------------------------------
// Clusters

const SERVERS = [
  'https://a.example.com',
  'https://b.example.com:6443',
  'https://b.example.com:6443/',
  'https://[2001:DB8::1]:6443/x',
  'https://kubernetes.default.svc',
  'https://kubernetes.default.svc/',
  'http://10.0.0.1',
  'a.example.com',
  '',
];
const CLUSTER_NAMES = ['prod', 'dev', 'in-cluster', 'https://a.example.com', ''];
const CONFIGS = [
  '{"username":"u","password":"p<&>","tlsClientConfig":{"insecure":true}}',
  '{"bearerToken":"t","tlsClientConfig":{"serverName":"x","caData":"Y2E=","insecure":false}}',
  '{"execProviderConfig":{"command":"c","args":["a"],"env":{"B":"1","A":"2"},"apiVersion":"v1","config":{"z":1,"a":[1.5]}}}',
  '{"awsAuthConfig":{"clusterName":"c","roleARN":"r"},"disableCompression":true,"proxyUrl":"http://p"}',
  '{}',
  '',
  '{',
  '{"tlsClientConfig":{"caData":"no base64!"}}',
  '{"username":5}',
];
const ANNOTATIONS = {
  'managed-by': 'argocd.argoproj.io',
  'argocd.argoproj.io/refresh': '2026-01-01T00:00:00Z',
  'kubectl.kubernetes.io/last-applied-configuration': '{}',
  note: 'x',
};

const clusterSecret = () => ({
  Labels: { [TYPE]: 'cluster', ...part({ tier: 'x', region: 'y' }) },
  Annotations: {
    ...part(ANNOTATIONS),
    ...(random.chance(0.1) && { 'argocd.argoproj.io/refresh': 'soon' }),
  },
  Data: {
    server: random.pick(SERVERS),
    name: random.pick(CLUSTER_NAMES),
    config: random.pick(CONFIGS.slice(0, 5)),
    ...part(
      {
        config: random.pick(CONFIGS),
        namespaces: random.pick(['a, b', 'a', '', ',']),
        shard: random.pick(INTEGER),
        clusterResources: random.pick(FLAG),
        project: random.pick(['p', 'q', '']),
      },
      0.4,
    ),
  },
});

const cluster = (): Cluster => ({
  server: random.pick(SERVERS),
  name: random.pick(CLUSTER_NAMES),
  config: {
    ...part({
      username: 'u',
      password: 'p<',
      bearerToken: 't',
      disableCompression: true,
      proxyUrl: 'http://p',
    }),
    ...part({ tlsClientConfig: part({ insecure: true, serverName: 's', caData: 'Y2E=' }) }, 0.8),
    ...part({
      awsAuthConfig: { clusterName: 'c' },
      execProviderConfig: { command: 'c', env: { b: '1', a: '2' } },
    }),
    // Clients of the API may leave out the parts that the type requires.
  } as ClusterConfig,
  ...part({
    namespaces: random.pick([['a', 'b'], []]),
    shard: random.pick([0, 3]),
    clusterResources: true,
    project: 'p',
    labels: { a: 'b' },
    annotations: part(ANNOTATIONS),
    refreshRequestedAt: '2026-02-03T04:05:06Z',
  }),
});

const clusterStep = (): Step =>
  random.pick<() => Step>([
    () => ({ Op: 'listClusters' }),
    () => ({ Op: 'getCluster', Server: random.pick(SERVERS) }),
    () => ({ Op: 'getCluster', Server: random.pick(SERVERS) }),
    () => ({ Op: 'createCluster', Cluster: cluster() }),
    () => ({ Op: 'createCluster', Cluster: cluster() }),
    () => ({ Op: 'updateCluster', Cluster: cluster() }),
    () => ({ Op: 'updateCluster', Cluster: cluster() }),
    () => ({ Op: 'deleteCluster', Server: random.pick(SERVERS) }),
    () => ({ Op: 'clusterServersByName', Name: random.pick(CLUSTER_NAMES) }),
    () => ({ Op: 'projectClusters', Project: random.pick(['p', 'q', '']) }),
    () => ({
      Op: 'destinationCluster',
      Destination: part({ server: random.pick(SERVERS), name: random.pick(CLUSTER_NAMES) }, 0.6),
    }),
  ])();

// ---------------------------------------------------------------------------------------------------------------
// Repositories

const REPOSITORIES = [
  'https://git.example.com/org/app',
  'https://git.example.com/org/app.git',
  'https://GIT.example.com/org/app',
  'https://git.example.com/org/other',
  'git@git.example.com:org/app.git',
  'ssh://git@git.example.com/org/app',
  'https://charts.example.com',
  'oci://registry.example.com/charts',
  'registry.example.com/charts',
  'https://user:pass@git.example.com/org/app',
  '://bad',
  '',
];
const PREFIXES = [
  ...REPOSITORIES,
  'https://git.example.com',
  'https://git.example.com/org',
  'https://git.example.com/or',
];
const PROJECTS = ['', 'p', 'q'];

const CREDENTIALS = {
  username: 'u',
  password: 'p',
  bearerToken: 'b',
  sshPrivateKey: 'k',
  tlsClientCertData: 'c',
  tlsClientCertKey: 'ck',
  githubAppPrivateKey: 'g',
  githubAppEnterpriseBaseUrl: 'https://ghe.example.com',
  gcpServiceAccountKey: '{}',
  proxy: 'http://proxy',
  noProxy: 'x',
  azureServicePrincipalClientSecret: 'as',
  azureActiveDirectoryEndpoint: 'ae',
  azureServicePrincipalClientId: 'ai',
  azureServicePrincipalTenantId: 'at',
};
const TYPES = ['git', 'helm', 'oci', 'HELM', ''];

/** Data of a secret; now and then with a value that cannot be read. */
const repositoryData = (extra: Record<string, string>): Record<string, string> => ({
  type: random.pick(TYPES),
  ...part(CREDENTIALS, 0.1),
  ...part(
    {
      enableOCI: random.pick(FLAG.slice(0, 2)),
      insecureOCIForceHttp: 'true',
      githubAppID: random.pick(INTEGER.slice(0, 3)),
      githubAppInstallationID: '7',
      forceHttpBasicAuth: 'true',
      useAzureWorkloadIdentity: 'true',
      ...extra,
    },
    0.15,
  ),
  ...(random.chance(0.1) && {
    [random.pick(['enableOCI', 'githubAppID', 'forceHttpBasicAuth', 'insecure', 'depth', 'enableLfs'])]:
      random.pick([...FLAG, ...INTEGER]),
  }),
});

const repositorySecret = () => ({
  Labels: { [TYPE]: random.pick(['repository', 'repository', 'repository-write']) },
  Annotations: part({ 'managed-by': 'argocd.argoproj.io' }),
  Data: {
    url: random.pick(REPOSITORIES),
    project: random.pick(PROJECTS),
    name: random.pick(['n', '']),
    ...repositoryData({ insecure: 'true', insecureIgnoreHostKey: 'true', enableLfs: 'true', depth: '3' }),
  },
});

const credentialsSecret = () => ({
  Labels: { [TYPE]: random.pick(['repo-creds', 'repo-creds', 'repo-write-creds']) },
  Annotations: part({ 'managed-by': 'argocd.argoproj.io' }),
  Data: {
    url: random.pick(PREFIXES),
    ...repositoryData({ azureServicePrincipalClientID: 'AI', azureServicePrincipalTenantID: 'AT' }),
  },
});

const FLAGS_AND_NUMBERS = {
  enableOCI: true,
  insecureOCIForceHttp: true,
  forceHttpBasicAuth: true,
  useAzureWorkloadIdentity: true,
  githubAppID: 5,
  githubAppInstallationID: 6,
};
const repository = (): Repository => ({
  repo: random.pick(REPOSITORIES),
  ...part({ ...CREDENTIALS, ...FLAGS_AND_NUMBERS }, 0.2),
  ...part({ project: random.pick(PROJECTS), name: 'n', type: random.pick(TYPES), insecure: true, depth: 2 }),
  ...part({ insecureIgnoreHostKey: true, enableLfs: true, webhookManifestCacheWarmDisabled: true }, 0.2),
});
const credentials = (): RepoCreds => ({
  url: random.pick(PREFIXES),
  ...part({ ...CREDENTIALS, ...FLAGS_AND_NUMBERS, type: random.pick(TYPES) }, 0.2),
});

function repositoryStep(): Step {
  const Write = random.chance(0.3);
  const URL = random.pick(random.chance(0.5) ? REPOSITORIES : PREFIXES);
  const Project = random.pick(PROJECTS);
  return random.pick<() => Step>([
    () => ({ Op: 'getRepository', Write, URL, Project }),
    () => ({ Op: 'getRepository', Write, URL, Project }),
    () => ({ Op: 'listRepositories', Write }),
    () => ({ Op: 'listRepositories', Type: random.pick(['helm', 'oci']) }),
    () => ({ Op: 'projectRepositories', Write, Project }),
    () => ({ Op: 'repositoryExists', Write, URL, Project }),
    () => ({ Op: 'createRepository', Write, Repository: repository() }),
    () => ({ Op: 'createRepository', Write, Repository: repository() }),
    () => ({ Op: 'updateRepository', Write, Repository: repository() }),
    () => ({ Op: 'updateRepository', Write, Repository: repository() }),
    () => ({ Op: 'deleteRepository', Write, URL, Project }),
    () => ({ Op: 'listCredentials', Write }),
    () => ({ Op: 'allCredentials', Type: random.pick(['helm', 'oci']) }),
    () => ({ Op: 'getCredentials', Write, URL }),
    () => ({ Op: 'createCredentials', Write, Credentials: credentials() }),
    () => ({ Op: 'createCredentials', Write, Credentials: credentials() }),
    () => ({ Op: 'updateCredentials', Write, Credentials: credentials() }),
    () => ({ Op: 'deleteCredentials', Write, URL }),
  ])();
}

const secretsOf = <T>(make: () => T, max: number): Record<string, T> =>
  Object.fromEntries(Array.from({ length: random.int(max + 1) }, (_, index) => [`s${index}`, make()]));

test('clusters', async () => {
  const cases = Array.from({ length: 400 }, () => ({
    World: {
      Data: part({ 'cluster.inClusterEnabled': 'false' }, 0.3),
      Others: secretsOf(clusterSecret, 4),
    },
    Steps: Array.from({ length: 8 }, clusterStep),
  }));
  await compareDatabases('clusters', cases);
});

test('repositories and credentials', async () => {
  const cases = Array.from({ length: 400 }, () => ({
    World: {
      Others: { ...secretsOf(repositorySecret, 5), ...prefixed(secretsOf(credentialsSecret, 4)) },
    },
    Steps: Array.from({ length: 8 }, repositoryStep),
  }));
  await compareDatabases('repositories', cases);
});

const prefixed = <T>(secrets: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(secrets).map(([name, secret]) => [`c${name}`, secret]));

test('names of cluster secrets', () => {
  const servers = [
    ...SERVERS,
    'https://[::1]',
    'https://[fe80::1%25eth0]:1',
    'https://1.2.3.4:8443/a?b#c',
    'mailto:x',
    '/path',
    'https://x y',
    'https://[::1',
    'HTTPS://Example.COM',
  ];
  const answers = originalAnswers(
    'settings/secret-names',
    servers.map((p) => ({ op: 'secretName', p })),
    ORACLE,
  );
  for (const [index, server] of servers.entries()) {
    let ours: JsonObject;
    try {
      ours = { result: clusterSecretName(server) };
    } catch (error) {
      ours = { error: causeText(error) };
    }
    const { result, error } = answers[index] ?? {};
    assert.deepEqual(ours, error === undefined ? { result } : { error }, server);
  }
});

test('hashes of clusters', () => {
  const clusters = Array.from({ length: 300 }, cluster);
  const answers = originalAnswers(
    'settings/cluster-hashes',
    clusters.map((p) => ({ op: 'clusterHash', p })),
    ORACLE,
  );
  for (const [index, input] of clusters.entries())
    assert.equal(String(clusterIdentityHash(input)), answers[index]?.result, JSON.stringify(input));
});

/** Leaves out a few of the fields. */
const most = <T extends object>(fields: T): Partial<T> => part(fields, 0.7);

test('what users see of clusters and repositories has no credentials', () => {
  const secret = (): string => `secret-${random.int(1000)}`;
  const text = (): string => random.pick(['a', 'b', '']);
  const flag = (): boolean => random.chance(0.5);
  const cases = Array.from({ length: 300 }, () => ({
    Cluster: most({
      server: 'https://prod.example.com',
      name: text(),
      project: text(),
      namespaces: random.pick([[], ['a', 'b']]),
      clusterResources: flag(),
      shard: random.int(3),
      labels: { team: 'a' },
      annotations: { note: 'b' },
      refreshRequestedAt: '2026-01-02T03:04:05Z',
      serverVersion: 'v1',
      info: { applicationsCount: 1, connectionState: { status: 'Failed', message: 'x', attemptedAt: null } },
      config: most({
        username: text(),
        password: secret(),
        bearerToken: secret(),
        proxyUrl: text(),
        disableCompression: flag(),
        awsAuthConfig: { clusterName: text(), roleARN: 'arn' },
        execProviderConfig: { command: 'login', args: [secret()], env: { TOKEN: secret() } },
        tlsClientConfig: most({
          insecure: flag(),
          serverName: text(),
          caData: 'Y2E=',
          certData: 'Y2VydA==',
          keyData: 'a2V5',
        }),
      }),
    }),
    Repository: most({
      repo: random.pick(['https://git.example.com/apps', 'oci://registry.example.com/apps']),
      type: random.pick(['git', 'helm', 'oci', '']),
      name: text(),
      username: text(),
      password: secret(),
      bearerToken: secret(),
      sshPrivateKey: secret(),
      tlsClientCertData: secret(),
      tlsClientCertKey: secret(),
      connectionState: { status: 'Failed', message: secret(), attemptedAt: null },
      insecure: flag(),
      insecureIgnoreHostKey: flag(),
      insecureOCIForceHttp: flag(),
      enableLfs: flag(),
      enableOCI: flag(),
      inheritedCreds: flag(),
      forceHttpBasicAuth: flag(),
      proxy: text(),
      noProxy: text(),
      project: text(),
      depth: random.int(3),
      githubAppPrivateKey: secret(),
      githubAppID: random.int(3),
      githubAppInstallationID: random.int(3),
      githubAppEnterpriseBaseUrl: text(),
      gcpServiceAccountKey: secret(),
      useAzureWorkloadIdentity: flag(),
      azureServicePrincipalClientId: text(),
      azureServicePrincipalClientSecret: secret(),
      azureServicePrincipalTenantId: text(),
      azureActiveDirectoryEndpoint: text(),
    }),
  }));
  const [answer] = originalAnswers(
    'settings/sanitized',
    [{ op: 'many', p: { Op: 'sanitized', Items: cases } }],
    ORACLE,
  );
  const answers = (answer?.result ?? []) as { result: JsonObject }[];
  for (const [index, { Cluster: cluster, Repository: repository }] of cases.entries()) {
    const ours = {
      cluster: sanitizedCluster({ server: '', name: '', ...cluster } as Cluster),
      repository: sanitizedRepository({ repo: '', ...repository }),
    };
    assert.ok(!JSON.stringify(ours).includes('secret-'));
    assert.deepEqual(compact(ours), compact(answers[index]?.result), JSON.stringify(cases[index]));
  }
});
