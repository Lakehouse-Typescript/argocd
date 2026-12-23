/** Repositories and credentials for them: the same answers and stored secrets as the original. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import type { StoredAppState } from '../../src/cache/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { gitHandler, serve, TestRepository, temporaryDirectory } from '../git/support.ts';
import { pushImage, startPackageServer } from '../repo/service-support.ts';
import { createTar } from '../repo/support.ts';
import { secretOf } from '../settings/fake-source.ts';
import { type Answer, asEverybody, compareScene, type Scene, type Step } from './scene.ts';

const DEPLOYER = 'proj:guestbook:deployer';
const USERS = [undefined, 'admin:login', 'alice:login', DEPLOYER];

/** A Git server with a repository for all and one with a password, and a server for charts and images. */
async function startServers(): Promise<Record<string, string>> {
  const root = temporaryDirectory();
  const files = {
    'web/web.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: web}\n',
    'chart/Chart.yaml': 'apiVersion: v2\nname: chart\nversion: 1.0.0\n',
    'chart/values.yaml': 'greeting: hello\n',
    'chart/templates/a.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n',
    'layers/kustomization.yaml': 'resources: [../web/web.yaml]\n',
  };
  for (const name of ['public', 'private']) {
    const repository = new TestRepository(join(root, name));
    repository.commit(files);
    repository.git('tag', 'v1.0.0');
    repository.git('branch', 'next');
  }
  const password = `Basic ${Buffer.from('jane:secret').toString('base64')}`;
  const git = await serve(
    gitHandler(
      root,
      ({ url = '', headers }) => !url.startsWith('/private') || headers.authorization === password,
    ),
  );
  const packages = temporaryDirectory();
  const charts = join(packages, 'charts', 'public');
  mkdirSync(charts, { recursive: true });
  const chart = 'apiVersion: v2\nname: guestbook\nversion: 1.0.0\n';
  writeFileSync(
    join(charts, 'guestbook-1.0.0.tgz'),
    gzipSync(createTar({ name: 'guestbook/Chart.yaml', content: chart })),
  );
  writeFileSync(
    join(charts, 'index.yaml'),
    'apiVersion: v1\nentries:\n  guestbook:\n  - {name: guestbook, version: 1.0.0, urls: [guestbook-1.0.0.tgz]}\n',
  );
  const mediaType = 'application/vnd.oci.image.layer.v1.tar+gzip';
  const layer = gzipSync(createTar({ name: 'web.yaml', content: files['web/web.yaml'] }));
  pushImage(packages, 'web', '1.0.0', { layers: [{ content: layer, mediaType }] });
  const host = await startPackageServer(packages);
  return { '<git>': git, '<charts>': `http://${host}/charts/public`, '<oci>': `oci://${host}/web` };
}

const withEscapes = (places: Record<string, string>): Record<string, string> => ({
  ...places,
  ...Object.fromEntries(
    Object.entries(places).map(([name, place]) => [name.replace('>', '-id>'), encodeURIComponent(place)]),
  ),
});

const stored = (type: string, name: string, data: Record<string, string>): KubernetesObject =>
  secretOf(name, data, { 'argocd.argoproj.io/secret-type': type });

const appOf = (name: string, project: string, path: string): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name },
  spec: {
    project,
    destination: { server: 'https://kubernetes.default.svc', namespace: 'web' },
    source: { repoURL: 'https://git.example.com/web', path },
  },
});

const objects = [
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'guestbook' },
    spec: {
      sourceRepos: ['*'],
      roles: [
        {
          name: 'deployer',
          policies: ['repositories', 'write-repositories', 'applications'].map(
            (resource) => `p, ${DEPLOYER}, ${resource}, *, guestbook/*, allow`,
          ),
          jwtTokens: [{ iat: 1_700_000_000, id: `id-of-${DEPLOYER}` }],
        },
      ],
    },
  },
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'strict' },
    spec: { sourceRepos: ['https://git.example.com/other'] },
  },
  appOf('web', 'guestbook', 'web'),
  stored('repository', 'repo-public', { type: 'git', url: '<git>/public', name: 'public' }),
  stored('repository', 'repo-private', {
    type: 'git',
    url: '<git>/private',
    username: 'jane',
    password: 'secret',
    project: 'guestbook',
    // Not a secret for the original, and the user interface needs it to change the repository.
    proxy: 'http://user:shown@proxy.example.com',
    noProxy: '*',
    insecure: 'true',
    enableLfs: 'true',
  }),
  stored('repository', 'repo-wrong', {
    type: 'git',
    url: '<git>/private',
    username: 'jane',
    password: 'wrong',
  }),
  stored('repository', 'repo-charts', { type: 'helm', url: '<charts>', name: 'charts' }),
  stored('repository', 'repo-oci', { type: 'oci', url: '<oci>', name: 'oci', insecureOCIForceHttp: 'true' }),
  stored('repository', 'repo-ssh', {
    type: 'git',
    url: 'git@git.example.com:web.git',
    sshPrivateKey: 'hidden',
  }),
  stored('repository', 'repo-app', {
    type: 'git',
    url: 'https://github.example.com/app',
    githubAppID: '1',
    githubAppInstallationID: '2',
    githubAppPrivateKey: 'hidden',
    githubAppEnterpriseBaseUrl: 'https://github.example.com/api/v3',
    project: 'guestbook',
  }),
  stored('repository-write', 'repo-write', {
    type: 'git',
    url: '<git>/private',
    username: 'jane',
    password: 'secret',
  }),
  stored('repo-creds', 'creds-jane', {
    type: 'git',
    url: 'https://git.example.com',
    username: 'jane',
    password: 'hidden',
  }),
  stored('repo-creds', 'creds-helm', {
    type: 'helm',
    url: 'https://charts.example.com',
    enableOCI: 'true',
    tlsClientCertData: 'x',
    tlsClientCertKey: 'hidden',
  }),
  stored('repo-write-creds', 'creds-write', {
    url: 'https://git.example.com',
    username: 'writer',
    password: 'hidden',
  }),
];

const config = { 'accounts.alice': 'login' };
const rbac = {
  'policy.csv': `p, alice, repositories, get, *, allow
p, alice, repositories, create, guestbook/*, allow
p, alice, repositories, update, guestbook/*, allow
p, alice, applications, get, guestbook/*, allow
p, alice, write-repositories, get, *, deny`,
};
/** Known connections of repositories that nobody can reach. */
const prepare = async (state: StoredAppState): Promise<void> => {
  const attemptedAt = '2024-05-05T00:00:00Z';
  const url = 'git@git.example.com:web.git';
  await state.setRepoConnectionState(url, '', { status: 'Failed', message: 'no route', attemptedAt });
  const app = 'https://github.example.com/app';
  await state.setRepoConnectionState(app, 'guestbook', { status: 'Successful', message: '', attemptedAt });
};
const hydrator = { flags: ['--hydrator-enabled'], options: { hydratorEnabled: true } };

/** Repositories are in the order of their addresses, which contain the random ports of the servers. */
const byPlaceholder = (answer: Answer, { path }: Step): Answer => {
  if (!/^\/api\/v1\/(write-)?repositories$/.test(path ?? '')) return answer;
  const { items } = answer.body as { items?: { repo: string; project?: string }[] };
  const key = ({ repo, project = '' }: { repo: string; project?: string }): string => `${project}/${repo}`;
  items?.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return answer;
};

test('repositories as different users', async (t) => {
  const appdetails = (id: string, body: object): Step => ({
    method: 'POST',
    path: `/api/v1/repositories/${id}/appdetails`,
    body,
  });
  const gitSource = (path: string) => ({ source: { repoURL: '<git>/public', path, targetRevision: 'HEAD' } });
  const scene: Scene = {
    config,
    rbac,
    objects,
    places: withEscapes(await startServers()),
    prepare,
    ...hydrator,
    steps: asEverybody(
      USERS,
      { path: '/api/v1/repositories' },
      { path: '/api/v1/write-repositories' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic' },
      { path: '/api/v1/repositories/<git-id>%2Fprivate' },
      { path: '/api/v1/repositories/<git-id>%2Fprivate?appProject=guestbook' },
      { path: '/api/v1/repositories/<git-id>%2Fprivate?appProject=other' },
      { path: '/api/v1/repositories/missing' },
      { path: '/api/v1/write-repositories/<git-id>%2Fprivate' },
      { path: '/api/v1/write-repositories/missing' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/refs' },
      { path: '/api/v1/repositories/<git-id>%2Fprivate/refs?appProject=guestbook' },
      { path: '/api/v1/repositories/missing/refs' },
      { path: '/api/v1/repositories/<oci-id>/oci-tags' },
      { path: '/api/v1/repositories/<charts-id>/helmcharts' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/helmcharts' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/apps?revision=HEAD&appName=new&appProject=guestbook' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/apps?revision=HEAD&appName=new&appProject=strict' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/apps?revision=HEAD&appName=new&appProject=missing' },
      { path: '/api/v1/repositories/<git-id>%2Fpublic/apps' },
      appdetails('<git-id>%2Fpublic', { ...gitSource('chart'), appName: 'new', appProject: 'guestbook' }),
      appdetails('<git-id>%2Fpublic', { ...gitSource('layers'), appName: 'new', appProject: 'guestbook' }),
      appdetails('<git-id>%2Fpublic', { ...gitSource('web'), appName: 'new', appProject: 'strict' }),
      appdetails('<git-id>%2Fpublic', { ...gitSource('web'), appName: 'web', appProject: 'guestbook' }),
      appdetails('<git-id>%2Fpublic', { appName: 'web', appProject: 'guestbook' }),
      appdetails('missing', { source: { repoURL: 'missing' }, appName: 'web', appProject: 'guestbook' }),
    ),
  };
  await compareScene(t, 'repositories', scene, byPlaceholder);
});

test('sources of applications', async (t) => {
  const repoURL = '<git>/public';
  const source = (path: string, more: object = {}) => ({ repoURL, path, targetRevision: 'HEAD', ...more });
  const withValues = (file: string) => source('chart', { helm: { valueFiles: [file] } });
  const application = (name: string, spec: object, history: object[] = []): KubernetesObject => ({
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: { name },
    spec: {
      project: 'guestbook',
      destination: { server: 'https://kubernetes.default.svc', namespace: 'web' },
      ...spec,
    },
    ...(history.length > 0 && {
      status: { history: history.map((entry) => ({ deployedAt: '2024-05-05T00:00:00Z', ...entry })) },
    }),
  });
  const applications = [
    application('one', { source: withValues('values.yaml') }, [
      { id: 0, revision: 'v1.0.0', source: source('web') },
      { id: 1, revision: 'v1.0.0', source: source('layers') },
    ]),
    application('many', { sources: [withValues('values.yaml'), source('web')] }, [
      { id: 0, revisions: ['v1.0.0', 'next'], sources: [source('layers'), source('chart')] },
      { id: 1, sources: [source('layers'), source('layers')] },
    ]),
    application('hydrated', {
      sourceHydrator: {
        drySource: source('chart', { path: 'chart' }),
        syncSource: { targetBranch: 'next', path: 'web' },
      },
    }),
  ];
  const details = (appName: string, one: object, more: object = {}): Step => ({
    method: 'POST',
    path: '/api/v1/repositories/<git-id>%2Fpublic/appdetails',
    body: { source: one, appName, appProject: 'guestbook', ...more },
  });
  const at = (path: string, targetRevision: string) => source(path, { targetRevision });
  await compareScene(t, 'sources', {
    config,
    rbac: {
      'policy.csv': `p, alice, repositories, get, *, allow
p, alice, applications, get, guestbook/*, allow`,
    },
    objects: [...objects, ...applications],
    places: withEscapes(await startServers()),
    ...hydrator,
    steps: asEverybody(
      ['alice:login', 'admin:login'],
      details('one', withValues('values.yaml')),
      details('one', withValues('/etc/passwd')),
      details('one', withValues('../web/web.yaml')),
      details('one', source('web')),
      details('one', at('web', 'v1.0.0')),
      details('one', at('layers', 'v1.0.0')),
      details('one', at('layers', 'v1.0.0'), { appProject: 'strict' }),
      details('many', withValues('values.yaml')),
      details('many', source('web'), { sourceIndex: 1 }),
      details('many', at('layers', 'v1.0.0'), { sourceIndex: 0, versionId: 0 }),
      details('many', at('chart', 'next'), { sourceIndex: 1, versionId: 0 }),
      details('many', at('chart', 'next'), { sourceIndex: 0, versionId: 0 }),
      details('many', at('layers', 'v1.0.0'), { sourceIndex: 0, versionId: 1 }),
      details('hydrated', source('chart')),
      details('hydrated', at('web', 'next')),
      details('hydrated', source('layers')),
    ),
  });
});

/** For an empty URL the original says in other words at which step it failed. */
const withoutStep = (answer: Answer): Answer =>
  JSON.parse(
    JSON.stringify(answer).replace(
      /unable to (ls-remote HEAD on repository|initialize git client): repository/g,
      'repository',
    ),
  );

test('changes of repositories', async (t) => {
  const request =
    (method: string, prefix: string) =>
    (repository: unknown, as = 'admin:login', query = ''): Step => ({
      as,
      method,
      path: `/api/v1/${prefix}${query}`,
      body: repository,
    });
  const post = request('POST', 'repositories');
  const postWrite = request('POST', 'write-repositories');
  const put = request('PUT', 'repositories/<git-id>%2Fprivate');
  const putWrite = request('PUT', 'write-repositories/<git-id>%2Fprivate');
  const validate = request('POST', 'repositories/<git-id>%2Fprivate/validate');
  const validateWrite = request('POST', 'write-repositories/<git-id>%2Fprivate/validate');
  const remove = (path: string, as = 'admin:login'): Step => ({
    as,
    method: 'DELETE',
    path: `/api/v1/${path}`,
  });
  const jane = { username: 'jane', password: 'secret' };
  const scene: Scene = {
    config,
    rbac,
    objects,
    places: withEscapes(await startServers()),
    prepare,
    ...hydrator,
    steps: [
      post({ repo: '<git>/public/', name: 'slash' }),
      post({ repo: '<git>/public' }),
      post({ repo: '<git>/public', name: 'public' }),
      post({ repo: '<git>/public', name: 'other' }),
      post({ repo: '<git>/public', name: 'other' }, 'admin:login', '?upsert=true'),
      post({ repo: '<git>/public', project: 'guestbook' }, 'alice:login'),
      post({ repo: '<git>/public', project: 'other' }, 'alice:login'),
      post({ repo: '<git>/public', project: 'guestbook', ...jane }, DEPLOYER),
      post({ repo: '<git>/missing' }),
      post({ repo: '<charts>', type: 'helm', name: '' }),
      post({ repo: '<charts>', type: 'helm', name: 'again' }),
      post({ repo: '' }),
      post({}),
      post({ repo: 'nonsense' }),
      post({ repo: 'https://git.example.com/x', type: 'other', project: 'guestbook' }),
      { method: 'POST', path: '/api/v1/repositories', body: { repo: '<git>/public' } },
      put({ repo: '<git>/private', project: 'guestbook', ...jane }, 'alice:login'),
      put({ repo: '<git>/private', ...jane }, 'alice:login'),
      put({ repo: '<git>/private', username: 'jane' }),
      put({ repo: '<git>/private', project: 'other' }),
      put({ project: 'guestbook', bearerToken: 'hidden', forceHttpBasicAuth: true, depth: 1 }),
      validate('<git>/private', 'admin:login', '?username=jane&password=secret'),
      validate('<git>/private', 'admin:login', '?username=jane&password=wrong'),
      validate('<git>/private', 'admin:login'),
      validate('<git>/private', 'alice:login', '?project=guestbook&username=jane&password=secret'),
      validate('<git>/private', 'alice:login', '?project=other&username=jane&password=secret'),
      validateWrite('<git>/private', 'admin:login', '?username=jane&password=secret'),
      validateWrite('<git>/private', 'alice:login', '?username=jane&password=secret'),
      postWrite({ repo: '<git>/private' }),
      postWrite({ repo: '<git>/private', ...jane }),
      postWrite({ repo: '<git>/private', ...jane, name: 'x' }),
      postWrite({ repo: '<git>/private', ...jane, project: 'guestbook' }, DEPLOYER),
      postWrite({ repo: '<git>/private', ...jane, project: 'guestbook' }, 'alice:login'),
      putWrite({ repo: '<git>/private', ...jane, name: 'x' }),
      putWrite({ repo: '<git>/private', ...jane, project: 'missing' }),
      remove('repositories/missing'),
      remove('repositories/<git-id>%2Fpublic', 'alice:login'),
      remove('repositories/<git-id>%2Fpublic?appProject=guestbook', DEPLOYER),
      remove('repositories/<git-id>%2Fpublic'),
      remove('repositories/<git-id>%2Fpublic'),
      remove('write-repositories/<git-id>%2Fprivate', 'alice:login'),
      remove('write-repositories/<git-id>%2Fprivate'),
      remove('write-repositories/missing'),
    ],
  };
  await compareScene(t, 'repository-changes', scene, withoutStep);
});

test('without the hydrator', async (t) => {
  await compareScene(t, 'hydrator-disabled', {
    config,
    steps: [
      { path: '/api/v1/write-repositories' },
      { path: '/api/v1/write-repositories/x' },
      { method: 'POST', path: '/api/v1/write-repositories', body: { repo: 'x' } },
      { method: 'PUT', path: '/api/v1/write-repositories/x', body: { repo: 'x' } },
      { method: 'DELETE', path: '/api/v1/write-repositories/x' },
      { method: 'POST', path: '/api/v1/write-repositories/x/validate', body: 'x' },
      { path: '/api/v1/write-repocreds' },
    ].flatMap((step) => [step, { ...step, as: 'admin:login' }]),
  });
});

/** The original lists credentials in random order. */
const inOrder = (answer: Answer): Answer => {
  const { items } = answer.body as { items?: { url: string }[] };
  items?.sort((a, b) => (a.url < b.url ? -1 : 1));
  return answer;
};

test('credentials for repositories', async (t) => {
  const request = (method: string, path: string, body: unknown, as = 'admin:login'): Step => ({
    as,
    method,
    path: `/api/v1/${path}`,
    body,
  });
  const server = encodeURIComponent('https://git.example.com');
  const changes = ['repocreds', 'write-repocreds'].flatMap((kind) => [
    request('POST', kind, { url: 'https://new.example.com', username: 'jane', password: 'secret' }),
    request('POST', kind, { url: 'https://new.example.com', username: 'jane', password: 'secret' }),
    request('POST', kind, { url: 'https://new.example.com', username: 'joe', password: 'secret' }),
    request('POST', `${kind}?upsert=true`, {
      url: 'https://new.example.com',
      username: 'joe',
      password: 'secret',
    }),
    request('POST', kind, { url: 'https://new.example.com' }, 'alice:login'),
    request('POST', kind, { url: '' }),
    request('POST', kind, {}),
    request('POST', kind, {
      url: 'https://all.example.com',
      type: 'helm',
      enableOCI: true,
      sshPrivateKey: 'k',
      githubAppID: 5,
      githubAppInstallationID: 6,
      bearerToken: 't',
      gcpServiceAccountKey: 'g',
      forceHttpBasicAuth: true,
      useAzureWorkloadIdentity: true,
    }),
    request('PUT', `${kind}/${server}`, { url: 'https://git.example.com', username: 'other' }),
    request('PUT', `${kind}/${server}`, { username: 'other', password: 'p' }),
    request('PUT', `${kind}/missing`, { username: 'other' }),
    request('PUT', `${kind}/${server}`, { username: 'other' }, 'alice:login'),
    request('DELETE', `${kind}/${server}`, undefined, 'alice:login'),
    request('DELETE', `${kind}/${server}`, undefined),
    request('DELETE', `${kind}/${server}`, undefined),
    { as: 'admin:login', path: `/api/v1/${kind}` },
  ]);
  const scene: Scene = {
    config,
    rbac: { 'policy.csv': 'p, alice, repositories, get, https://git.example.com, allow' },
    objects,
    ...hydrator,
    steps: [
      ...asEverybody(USERS, { path: '/api/v1/repocreds' }, { path: '/api/v1/write-repocreds' }),
      ...changes,
    ],
  };
  await compareScene(t, 'repocreds', scene, inOrder);
});
