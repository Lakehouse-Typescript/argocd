import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { notFound } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};

const repositories = [
  {
    repo: 'https://git.example.com/apps.git',
    type: 'git',
    username: 'git',
    connectionState: { status: 'Successful', message: '', attemptedAt: '2024-03-01T10:20:30Z' },
  },
  {
    repo: 'https://charts.example.com',
    type: 'helm',
    name: 'charts',
    inheritedCreds: true,
    connectionState: { status: 'Failed', message: 'unable to connect: timeout' },
  },
  { repo: 'git@git.example.com:team/app.git', insecureIgnoreHostKey: true, enableLfs: true, project: 'web' },
  { repo: 'registry.example.com/charts', type: 'helm', enableOCI: true, insecure: true, bearerToken: 'x' },
  {
    repo: 'https://ghe.example.com/a/b',
    githubAppID: 5,
    githubAppInstallationID: 7,
    useAzureWorkloadIdentity: true,
  },
];
const creds = [
  { url: 'https://git.example.com/', username: 'git' },
  { url: 'git@git.example.com', sshPrivateKey: 'key' },
  { url: 'https://tls.example.com', tlsClientCertData: 'certificate', githubAppID: 5, type: 'helm' },
];
const answers = {
  'RepositoryService/ListRepositories': { items: repositories },
  'RepositoryService/Get': ({ repo }: Record<string, unknown>) =>
    repositories.find((item) => item.repo === repo) ?? notFound('repo', repo),
  'RepositoryService/ValidateAccess': ({ repo }: Record<string, unknown>) =>
    String(repo).includes('private') ? notFound('repo', repo) : {},
  'RepositoryService/CreateRepository': ({ repo }: Record<string, unknown>) => Object(repo),
  'RepositoryService/DeleteRepository': {},
  'RepoCredsService/ListRepositoryCredentials': { items: creds },
  'RepoCredsService/CreateRepositoryCredentials': (request: Record<string, unknown>) =>
    Object(request['creds']),
  'RepoCredsService/DeleteRepositoryCredentials': {},
};
const files = { id_rsa: 'private key\n', 'tls.crt': 'certificate\n', 'tls.key': 'key\n', 'app.pem': 'app\n' };

const add = (args: string | string[], more: Partial<Case> = {}): void => {
  const list = typeof args === 'string' ? args.split(' ') : args;
  cases[`${Object.keys(cases).length} ${list.join(' ')}`] = { args: list, answers, files, ...more };
};

for (const args of [
  'repo',
  'repo list',
  'repo list -o json',
  'repo list -o yaml',
  'repo list -o url',
  'repo list -o xml',
  'repo list --refresh hard',
  'repo list --refresh soft',
  'repo get',
  'repo get https://git.example.com/apps.git',
  'repo get https://charts.example.com --project web --refresh hard',
  'repo get https://ghe.example.com/a/b -o json',
  'repo get https://ghe.example.com/a/b -o yaml',
  'repo get https://ghe.example.com/a/b -o url',
  'repo get https://ghe.example.com/a/b -o xml',
  'repo get https://ghe.example.com/a/b --refresh x',
  'repo get https://none.example.com',
  'repo rm',
  'repo rm https://git.example.com/a https://git.example.com/b --project web',
  'repo add',
  'repo add https://git.example.com/a https://git.example.com/b',
  'repo add https://git.example.com/a',
  'repo add https://private.example.com/a',
  'repocreds',
  'repocreds list',
  'repocreds list -o json',
  'repocreds list -o yaml',
  'repocreds list -o url',
  'repocreds list -o xml',
  'repocreds rm',
  'repocreds rm https://git.example.com/a https://git.example.com/b',
  'repocreds add',
])
  add(args);
add('repo list', { answers: { 'RepositoryService/ListRepositories': {} } });
add('repo list -o yaml', { answers: { 'RepositoryService/ListRepositories': {} } });
add('repocreds list', { answers: { 'RepoCredsService/ListRepositoryCredentials': {} } });
add('repocreds list -o json', { answers: { 'RepoCredsService/ListRepositoryCredentials': {} } });
for (const input of ['y\n', 'n\n']) {
  add('repo rm https://git.example.com/a --prompts-enabled', { input });
  add('repocreds rm https://git.example.com/a --prompts-enabled', { input });
}

const CREDENTIALS: Pool = {
  type: ['git', 'helm', 'oci', ''],
  username: ['git'],
  password: ['secret'],
  'bearer-token': ['token'],
  'ssh-private-key-path': ['id_rsa', 'missing'],
  'enable-oci': [true],
  'insecure-oci-force-http': [true],
  'github-app-id': ['1', 'x'],
  'github-app-installation-id': ['2'],
  'github-app-private-key-path': ['app.pem', 'missing'],
  'github-app-enterprise-base-url': ['https://ghe.example.com/api/v3'],
  'gcp-service-account-key-path': ['app.pem', 'missing'],
  'force-http-basic-auth': [true],
  'use-azure-workload-identity': [true],
  'azure-service-principal-tenant-id': ['tenant'],
  'azure-service-principal-client-id': ['client'],
  'azure-service-principal-client-secret': ['secret'],
  'azure-active-directory-endpoint': ['https://login.example.com'],
  upsert: [true],
};
const REPOSITORY: Pool = {
  ...CREDENTIALS,
  name: ['charts'],
  project: ['web'],
  'insecure-ignore-host-key': [true],
  'insecure-skip-server-verification': [true],
  'enable-lfs': [true],
  proxy: ['http://proxy.example.com'],
  'no-proxy': ['*.example.com'],
  depth: ['1'],
  'webhook-manifest-cache-warm-disabled': [true],
};
const CERTIFICATES = [
  [],
  [],
  ['--tls-client-cert-path', 'tls.crt', '--tls-client-cert-key-path', 'tls.key'],
  ['--tls-client-cert-path', 'tls.crt'],
  ['--tls-client-cert-key-path=tls.key'],
  ['--tls-client-cert-path', 'missing', '--tls-client-cert-key-path', 'tls.key'],
  ['--tls-client-cert-path', 'tls.crt', '--tls-client-cert-key-path', 'missing'],
];
const URLS = [
  'https://git.example.com/a.git',
  'https://git.example.com/a.git',
  'git@git.example.com:a.git',
  'http://git.example.com/a.git',
  'registry.example.com/charts',
];
for (let i = 0; i < 100; i++) {
  const url = random.pick(URLS);
  const hasUser = random.chance(0.3)
    ? ['--username=git', ...(random.chance(0.5) ? ['--password=secret'] : [])]
    : [];
  const common = [url, ...hasUser, ...random.pick(CERTIFICATES)];
  add(['repo', 'add', ...common, ...randomFlags(random, REPOSITORY, 4)]);
  add([
    'repocreds',
    'add',
    ...common,
    ...randomFlags(random, { ...CREDENTIALS, 'proxy-url': ['http://p'] }, 3),
  ]);
}

compareWithOriginal('repo', cases);
