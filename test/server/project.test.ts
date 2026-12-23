/** Projects, their roles and tokens: the same answers, events and stored objects as the original. */
import { test } from 'node:test';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { secretOf } from '../settings/fake-source.ts';
import { asEverybody, compareScene, type Step } from './scene.ts';

const DEPLOYER = 'proj:guestbook:deployer';
const USERS = [undefined, 'admin:login', 'alice:login', DEPLOYER];

const projectOf = (name: string, spec: object, metadata: object = {}): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name, ...metadata },
  spec,
});

const roles = [
  {
    name: 'deployer',
    description: 'Deploys',
    policies: [`p, ${DEPLOYER}, applications, get, guestbook/*, allow`],
    groups: ['team'],
    jwtTokens: [{ iat: 1_700_000_000, id: `id-of-${DEPLOYER}` }],
  },
  { name: 'empty' },
];

const GUESTBOOK = {
  description: 'Guestbooks',
  sourceRepos: ['https://git.example.com/*'],
  destinations: [
    { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
    { name: 'remote', namespace: '*' },
  ],
  roles,
  syncWindows: [
    { kind: 'allow', schedule: '* * * * *', duration: '1h', applications: ['*'], manualSync: true },
    { kind: 'deny', schedule: '0 0 1 1 *', duration: '1m', namespaces: ['x'], timeZone: 'Europe/Berlin' },
  ],
};

const appOf = (name: string, project: string, destination: object, repoURL: string): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name },
  spec: { project, destination, source: { repoURL, path: 'web' } },
});

const objects = [
  projectOf('guestbook', GUESTBOOK, { labels: { global: 'no' } }),
  projectOf('shared', {
    sourceRepos: ['https://shared.example.com/*'],
    namespaceResourceWhitelist: [{ group: '', kind: 'ConfigMap' }],
  }),
  projectOf('used', {
    sourceRepos: ['*'],
    destinations: [{ server: '*', namespace: '*' }],
  }),
  projectOf('old-tokens', { roles: [{ name: 'ci', jwtTokens: [{ iat: 1_600_000_000 }] }] }),
  appOf(
    'web',
    'used',
    { server: 'https://kubernetes.default.svc', namespace: 'web' },
    'https://git.example.com/web',
  ),
  secretOf(
    'cluster-remote',
    {
      name: 'remote',
      server: 'https://remote.example.com',
      config: '{"bearerToken":"hidden"}',
      project: 'guestbook',
    },
    { 'argocd.argoproj.io/secret-type': 'cluster' },
  ),
  secretOf(
    'repo-guestbook',
    {
      type: 'git',
      url: 'https://git.example.com/web',
      password: 'hidden',
      username: 'user',
      project: 'guestbook',
    },
    { 'argocd.argoproj.io/secret-type': 'repository' },
  ),
];

const config = {
  'accounts.alice': 'login, apiKey',
  globalProjects: '- labelSelector: {matchLabels: {global: "no"}}\n  projectName: shared\n',
  'project.links': `- url: https://links.example.com/{{.project.metadata.name}}
  title: Dashboard
  description: Numbers
  icon.class: fa-chart
- url: https://links.example.com/hidden
  title: Hidden
  if: project.metadata.name == "other"
- url: https://links.example.com/{{.nothing.x}}
  title: Broken
`,
};

const rbac = {
  'policy.csv': `p, alice, projects, get, guestbook, allow
p, alice, projects, update, guestbook, allow
p, alice, projects, create, alice-*, allow
p, alice, projects, delete, alice-*, allow`,
};

test('projects as different users', async (t) => {
  await compareScene(t, 'projects', {
    config,
    rbac,
    objects,
    steps: asEverybody(
      USERS,
      { path: '/api/v1/projects' },
      { path: '/api/v1/projects?name=guestbook' },
      ...['guestbook', 'default', 'missing'].flatMap((name): Step[] => [
        { path: `/api/v1/projects/${name}` },
        { path: `/api/v1/projects/${name}/detailed` },
        { path: `/api/v1/projects/${name}/globalprojects` },
        { path: `/api/v1/projects/${name}/events` },
        { path: `/api/v1/projects/${name}/syncwindows` },
        { path: `/api/v1/projects/${name}/links` },
      ]),
    ),
  });
});

test('changes of projects', async (t) => {
  const post = (project: unknown, as = 'admin:login', more = {}): Step => ({
    as,
    method: 'POST',
    path: '/api/v1/projects',
    body: { project, ...more },
  });
  const put = (name: string, project: { metadata: object }, as = 'admin:login'): Step => ({
    as,
    method: 'PUT',
    path: `/api/v1/projects/${name}`,
    body: {
      project: {
        ...project,
        metadata: {
          ...project.metadata,
          namespace: 'srv-project-changes',
          resourceVersion: `@version:${name}`,
        },
      },
    },
  });
  const remove = (name: string, as = 'admin:login'): Step => ({
    as,
    method: 'DELETE',
    path: `/api/v1/projects/${name}`,
  });
  const named = (name: string, spec: object = {}, metadata: object = {}) => ({
    metadata: { name, ...metadata },
    spec,
  });
  const policy = (text: string, name = 'dev') => named('policies', { roles: [{ name, policies: [text] }] });
  await compareScene(t, 'project-changes', {
    config,
    rbac,
    objects,
    steps: [
      post(named('alice-1', { description: 'One' }), 'alice:login'),
      post(named('alice-1', { description: 'One' }), 'alice:login'),
      post(named('alice-1', { description: 'Two' }), 'alice:login'),
      post(named('alice-1', { description: 'Two' }), 'alice:login', { upsert: true }),
      post(named('alice-1', { description: 'Two' }), 'admin:login', { upsert: true }),
      post(named('bob-1'), 'alice:login'),
      post(named('bob-1'), DEPLOYER),
      { method: 'POST', path: '/api/v1/projects', body: { project: named('bob-1') } },
      post(undefined),
      post(null),
      post(
        named(
          'labels',
          {},
          {
            labels: { a: 'b' },
            annotations: { c: 'd' },
            finalizers: ['resources-finalizer.argocd.argoproj.io'],
          },
        ),
      ),
      post(policy('p, proj:policies:dev, applications, sync, policies/*, allow')),
      post(policy('p, proj:policies:dev, applications, sync, other/*, allow')),
      post(policy('p, proj:other:dev, applications, sync, policies/*, allow')),
      post(policy('p, proj:policies:dev, clusters, get, policies/*, allow')),
      post(policy('p, proj:policies:dev, projects, get, policies/*, allow')),
      post(policy('p, proj:policies:dev, applications, fly, policies/*, allow')),
      post(policy('p, proj:policies:dev, applications, sync, policies/*, maybe')),
      post(policy('nonsense')),
      post(policy('p, proj:policies:dev, applications, get, policies/*, allow', 'Bad Name')),
      post(named('double-role', { roles: [{ name: 'a' }, { name: 'a' }] })),
      post(
        named('double-policy', {
          roles: [
            {
              name: 'a',
              policies: [
                'p, proj:double-policy:a, applications, get, double-policy/*, allow',
                'p, proj:double-policy:a, applications, get, double-policy/*, allow',
              ],
            },
          ],
        }),
      ),
      post(named('double-group', { roles: [{ name: 'a', groups: ['g', 'g'] }] })),
      post(named('bad-group', { roles: [{ name: 'a', groups: ['g,h'] }] })),
      post(
        named('double-destination', {
          destinations: [
            { server: 'a', namespace: 'b' },
            { server: 'a', namespace: 'b' },
          ],
        }),
      ),
      post(named('bad-destination', { destinations: [{ server: '!*', namespace: 'b' }] })),
      post(named('bad-destination', { destinations: [{ server: 'a', namespace: '!*' }] })),
      post(named('double-repo', { sourceRepos: ['a', 'a'] })),
      post(named('bad-repo', { sourceRepos: ['!*'] })),
      post(named('double-namespace', { sourceNamespaces: ['a', 'a'] })),
      post(
        named('bad-window', {
          syncWindows: [{ kind: 'allow', schedule: 'x', duration: '1h', applications: ['*'] }],
        }),
      ),
      post(
        named('bad-window', {
          syncWindows: [{ kind: 'maybe', schedule: '* * * * *', duration: '1h', applications: ['*'] }],
        }),
      ),
      post(
        named('bad-window', {
          syncWindows: [{ kind: 'allow', schedule: '* * * * *', duration: 'x', applications: ['*'] }],
        }),
      ),
      post(named('bad-window', { syncWindows: [{ kind: 'allow', schedule: '* * * * *', duration: '1h' }] })),
      post(
        named('good-window', {
          syncWindows: [{ kind: 'allow', schedule: '* * * * *', duration: '1h', applications: ['*'] }],
        }),
      ),
      put('guestbook', named('guestbook', { ...GUESTBOOK, description: 'New' }), 'alice:login'),
      put('guestbook', named('other-name', GUESTBOOK), 'alice:login'),
      put('guestbook', named('guestbook', { ...GUESTBOOK, sourceRepos: ['*'] }), 'alice:login'),
      put(
        'guestbook',
        named('guestbook', { ...GUESTBOOK, destinations: [{ server: '*', namespace: '*' }] }),
        'alice:login',
      ),
      put('guestbook', named('guestbook', { ...GUESTBOOK, roles: [] }), 'alice:login'),
      put(
        'guestbook',
        named('guestbook', { ...GUESTBOOK, clusterResourceWhitelist: [{ group: '*', kind: '*' }] }),
        'alice:login',
      ),
      put(
        'guestbook',
        named('guestbook', { ...GUESTBOOK, namespaceResourceBlacklist: [{ group: '*', kind: '*' }] }),
        'alice:login',
      ),
      put('guestbook', named('guestbook', GUESTBOOK), 'admin:login'),
      put('guestbook', named('guestbook', GUESTBOOK), DEPLOYER),
      put('missing', named('missing')),
      put('used', named('used', { sourceRepos: ['*'] })),
      put(
        'used',
        named('used', {
          sourceRepos: ['https://other.example.com'],
          destinations: [{ server: '*', namespace: '*' }],
        }),
      ),
      put(
        'used',
        named('used', {
          description: 'fine',
          sourceRepos: ['*'],
          destinations: [{ server: '*', namespace: 'web' }],
        }),
      ),
      { as: 'admin:login', method: 'PUT', path: '/api/v1/projects/used', body: {} },
      remove('alice-1', 'alice:login'),
      remove('guestbook', 'alice:login'),
      remove('missing'),
      remove('default'),
      remove('used'),
      remove('labels'),
      { as: 'admin:login', path: '/api/v1/projects/guestbook/events' },
    ],
  });
});

test('projects that applications use', async (t) => {
  const cluster = 'https://kubernetes.default.svc';
  const git = 'https://git.example.com/web';
  const other = { server: 'https://other.example.com', namespace: 'other' };
  const spec = {
    sourceRepos: [git, 'https://other.example.com'],
    destinations: [{ server: cluster, namespace: 'web' }, other],
  };
  const put = (project: string, change: object): Step => ({
    as: 'admin:login',
    method: 'PUT',
    path: `/api/v1/projects/${project}`,
    body: {
      project: {
        metadata: {
          name: project,
          namespace: 'srv-projects-in-use',
          resourceVersion: `@version:${project}`,
        },
        spec: { ...spec, ...change },
      },
    },
  });
  const window = { kind: 'allow', schedule: '* * * * *', duration: '1h', applications: ['*'] };
  await compareScene(t, 'projects-in-use', {
    objects: [
      projectOf('one', spec),
      projectOf('two', spec),
      appOf('web', 'one', { server: cluster, namespace: 'web' }, git),
      appOf('lost', 'two', { name: 'nowhere', namespace: 'web' }, git),
    ],
    steps: [
      put('one', { destinations: [other] }),
      put('one', { destinations: [other, { server: cluster, namespace: 'w*' }] }),
      put('one', { destinations: [{ server: cluster, namespace: 'web' }] }),
      put('one', { sourceRepos: ['https://other.example.com'] }),
      put('one', { sourceRepos: ['https://other.example.com', 'https://git.example.com/*'] }),
      put('one', { sourceRepos: ['*'] }),
      put('one', { sourceRepos: ['*', `!${git}`] }),
      put('one', { sourceRepos: ['*'], destinations: [{ server: '*', namespace: '*' }] }),
      put('two', { syncWindows: [window] }),
      put('two', { sourceRepos: ['*'], syncWindows: [window] }),
      put('two', { destinations: [other] }),
      put('two', { destinations: [], sourceRepos: [] }),
      { as: 'admin:login', method: 'DELETE', path: '/api/v1/projects/one' },
      { as: 'admin:login', method: 'DELETE', path: '/api/v1/projects/two' },
      { as: 'admin:login', path: '/api/v1/projects/two' },
    ],
  });
});

test('tokens of projects', async (t) => {
  const path = (project: string, role: string): string => `/api/v1/projects/${project}/roles/${role}/token`;
  const create = (project: string, role: string, body: object, as = 'admin:login'): Step => ({
    as,
    method: 'POST',
    path: path(project, role),
    body,
  });
  const remove = (project: string, role: string, iat: number, query = '', as = 'admin:login'): Step => ({
    as,
    method: 'DELETE',
    path: `${path(project, role)}/${iat}${query}`,
  });
  await compareScene(t, 'project-tokens', {
    config,
    rbac,
    objects,
    steps: [
      create('guestbook', 'deployer', { id: 'a', expiresIn: 3600 }),
      create('guestbook', 'deployer', { id: 'a' }),
      create('guestbook', 'deployer', { id: 'b' }, 'alice:login'),
      create('guestbook', 'deployer', { id: 'c' }, DEPLOYER),
      create('guestbook', 'deployer', {}),
      create('guestbook', 'missing', { id: 'c' }),
      create('missing', 'deployer', { id: 'c' }),
      create('guestbook', 'empty', { id: 'x y,z' }),
      create('guestbook', 'empty', { expiresIn: -10 }),
      { as: 'admin:login', path: '/api/v1/projects/old-tokens' },
      remove('old-tokens', 'ci', 1_600_000_000),
      remove('guestbook', 'deployer', 5),
      remove('guestbook', 'deployer', 0, '?id=a'),
      remove('guestbook', 'deployer', 0, '?id=b', DEPLOYER),
      remove('guestbook', 'missing', 0, '?id=b'),
      remove('guestbook', 'deployer', 0, '?id=missing'),
      remove('missing', 'deployer', 0, '?id=b'),
      { as: DEPLOYER, path: '/api/v1/session/userinfo' },
      remove('guestbook', 'deployer', 1_700_000_000, '', 'alice:login'),
      { as: DEPLOYER, path: '/api/v1/session/userinfo' },
    ],
  });
});
