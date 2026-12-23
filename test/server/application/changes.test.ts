/** Creating, reading, changing and deleting applications: the same as the original, whoever asks. */
import { test } from 'node:test';
import {
  accounts,
  application,
  finishRefreshes,
  guestbookRepository,
  passwords,
  project,
} from './objects.ts';
import { asEverybody } from './programs.ts';
import { type ApplicationStep, compareApplications } from './scene.ts';

const places = { '<repo>': guestbookRepository().url };
const USERS = [undefined, 'admin:login', 'alice:login', 'bob:login', 'proj:web:reader'];

const rbac = {
  'policy.csv': `p, alice, applications, get, default/*, allow
p, alice, applications, create, default/new*, allow
p, alice, applications, update, web/*, allow`,
};
const web = project('web', {
  description: 'web pages',
  roles: [
    {
      name: 'reader',
      policies: ['p, proj:web:reader, applications, get, web/*, allow'],
      jwtTokens: [{ iat: 1_700_000_000, id: 'id-of-proj:web:reader' }],
    },
  ],
});
const strict = project('strict', {
  sourceRepos: ['https://example.com/allowed.git'],
  destinations: [{ server: '*', namespace: 'allowed' }],
});
const status = {
  health: { status: 'Healthy' },
  sync: { status: 'Synced', revision: 'abc', comparedTo: { destination: {}, source: { repoURL: '<repo>' } } },
  resources: [{ kind: 'Service', name: 'web', namespace: 'guestbook', status: 'Synced', version: 'v1' }],
  summary: { images: ['example.com/web:1'] },
};
const objects = [
  web,
  strict,
  application('guestbook', { metadata: { labels: { team: 'a' } }, status }),
  application('shop', {
    spec: { project: 'web' },
    metadata: { labels: { team: 'b', tier: 'front' } },
    status,
  }),
  application('lost', { spec: { project: 'missing' } }),
  application('elsewhere', { metadata: { namespace: 'team-a' } }),
];

test('reading applications', async (t) => {
  const paths = [
    '/api/v1/applications',
    '/api/v1/applications?projects=web',
    '/api/v1/applications?project=default&project=missing',
    '/api/v1/applications?name=shop',
    '/api/v1/applications?name=nothing',
    '/api/v1/applications?selector=team%3Da',
    '/api/v1/applications?selector=team%20in%20(a%2Cb)%2C!tier',
    '/api/v1/applications?selector=%2C',
    '/api/v1/applications?repo=https%3A%2F%2Fexample.com%2Fother.git',
    '/api/v1/applications?appNamespace=team-a',
    '/api/v1/applications?fields=items.metadata.name%2Citems.spec.project',
    '/api/v1/applications?fields=-items.status%2C-items.metadata',
    '/api/v1/applications/guestbook',
    '/api/v1/applications/guestbook?project=default',
    '/api/v1/applications/guestbook?project=web',
    '/api/v1/applications/guestbook?project=missing',
    '/api/v1/applications/shop',
    '/api/v1/applications/shop?project=web',
    '/api/v1/applications/lost',
    '/api/v1/applications/elsewhere',
    '/api/v1/applications/elsewhere?appNamespace=team-a',
    '/api/v1/applications/elsewhere?appNamespace=team-b',
    '/api/v1/applications/nothing',
    '/api/v1/applications/nothing?project=web',
    '/api/v1/applications/guestbook?resourceVersion=0',
    '/api/v1/applications/guestbook/managed-resources',
    '/api/v1/applications/guestbook/resource-tree',
    '/api/v1/applications/shop/syncwindows',
  ];
  await compareApplications(t, 'read', {
    places,
    config: accounts,
    secret: passwords,
    rbac,
    objects,
    control: finishRefreshes,
    steps: asEverybody(USERS, ...paths.map((path) => ({ path }))),
  });
});

test('creating applications', async (t) => {
  const post = (body: unknown, query = ''): ApplicationStep => ({
    method: 'POST',
    path: `/api/v1/applications${query}`,
    body,
  });
  const as = (user: string, step: ApplicationStep): ApplicationStep => ({ ...step, as: user });
  await compareApplications(t, 'create', {
    places,
    config: accounts,
    secret: passwords,
    rbac,
    objects,
    steps: [
      ...asEverybody(USERS, post(application('new-a'))),
      ...asEverybody(USERS, post(application('new-in-web', { spec: { project: 'web' } }))),
      as('admin:login', post(application('new-a'))),
      as('admin:login', post(application('new-a', { spec: { project: 'web' } }))),
      as('admin:login', post(application('new-a', { spec: { project: 'web' } }), '?upsert=true')),
      as('alice:login', post(application('new-a', { metadata: { labels: { a: 'b' } } }), '?upsert=true')),
      as('admin:login', post(application('new-b', { spec: { project: 'missing' } }))),
      as('admin:login', post(application('new-b', { spec: { project: '' } }))),
      as('admin:login', post(application('new-c', { spec: { project: 'strict' } }))),
      as('admin:login', post(application('new-c', { spec: { project: 'strict' } }), '?validate=false')),
      as('admin:login', post(application('new-d', { spec: { destination: {} } }))),
      as('admin:login', post(application('new-d', { spec: { destination: { name: 'nowhere' } } }))),
      as(
        'admin:login',
        post(application('new-d', { spec: { destination: { name: 'a', server: 'b' } } }), '?validate=false'),
      ),
      as('admin:login', post(application('new-e', { spec: { source: undefined } }))),
      as('admin:login', post(application('new-e', { spec: { source: { repoURL: '<repo>' } } }))),
      as('admin:login', post(application('Not_Valid'), '?validate=false')),
      as('admin:login', post(application('new-f', { metadata: { namespace: 'team-a' } }), '?validate=false')),
      as(
        'admin:login',
        post(
          application('new-g', { metadata: { namespace: 'argocd', finalizers: ['x'] }, status }),
          '?validate=false',
        ),
      ),
      as(
        'admin:login',
        post({ ...application('new-h'), operation: { sync: { revision: 'x' } } }, '?validate=false'),
      ),
      as('admin:login', post({}, '?validate=false')),
      as('admin:login', post({ metadata: {}, spec: {} })),
      as('admin:login', post('not json')),
      as('admin:login', post('')),
    ],
  });
});

test('changing applications', async (t) => {
  const put = (path: string, body: unknown): ApplicationStep => ({ method: 'PUT', path, body });
  const patch = (name: string, patchType: string, text: unknown, more: object = {}): ApplicationStep => ({
    method: 'PATCH',
    path: `/api/v1/applications/${name}`,
    body: { patchType, patch: typeof text === 'string' ? text : JSON.stringify(text), ...more },
  });
  const shop = (more: object = {}) =>
    application('shop', {
      spec: { project: 'web', ...more },
      metadata: { labels: { team: 'c' }, annotations: { x: 'y' } },
    });
  const admin = (step: ApplicationStep): ApplicationStep => ({ ...step, as: 'admin:login' });
  await compareApplications(t, 'change', {
    places,
    config: accounts,
    secret: passwords,
    rbac,
    objects,
    steps: [
      ...asEverybody(USERS, put('/api/v1/applications/shop?validate=false', shop())),
      ...asEverybody(
        USERS,
        put('/api/v1/applications/shop/spec?validate=false', shop({ revisionHistoryLimit: 3 }).spec),
      ),
      ...asEverybody(USERS, patch('shop', 'merge', { metadata: { labels: { team: 'd' } } })),
      admin(put('/api/v1/applications/shop', shop())),
      admin(put('/api/v1/applications/nothing', shop())),
      admin(
        put(
          '/api/v1/applications/shop?validate=false',
          application('shop', { spec: { project: 'default' } }),
        ),
      ),
      admin(put('/api/v1/applications/shop?project=default&validate=false', application('shop'))),
      admin(put('/api/v1/applications/shop/spec?validate=false', {})),
      admin(put('/api/v1/applications/shop/spec', { project: 'missing' })),
      admin(
        put(
          '/api/v1/applications/shop/spec?validate=false',
          shop({ project: 'default', source: { repoURL: 'http://127.0.0.1:1/x.git', path: 'y' } }).spec,
        ),
      ),
      admin(patch('shop', 'json', [{ op: 'replace', path: '/spec/source/path', value: 'other' }])),
      admin(patch('shop', 'json', [{ op: 'test', path: '/spec/source/path', value: 'wrong' }])),
      admin(patch('shop', 'json', [{ op: 'remove', path: '/spec/nothing' }])),
      admin(patch('shop', 'json', { op: 'remove' })),
      admin(patch('shop', 'json', [1])),
      admin(patch('shop', 'json', 'not json')),
      admin(patch('shop', '', [{ op: 'add', path: '/metadata/labels/new', value: 'yes' }])),
      admin(patch('shop', 'merge', 'not json')),
      admin(patch('shop', 'merge', [1])),
      admin(patch('shop', 'merge', { spec: { source: { path: null, chart: 'x' } } })),
      admin(patch('shop', 'merge', { spec: { source: 'text' } })),
      admin(patch('shop', 'merge', { metadata: { name: 'other' } })),
      admin(patch('shop', 'merge', { spec: { project: 'missing' } })),
      admin(patch('shop', 'strategic', {})),
      admin(
        patch('guestbook', 'merge', { status: { health: { status: 'Degraded' } }, operation: { sync: {} } }),
      ),
      admin(patch('nothing', 'merge', {})),
      admin({ path: '/api/v1/applications/shop' }),
    ],
  });
});

test('deleting applications', async (t) => {
  const remove = (name: string, query = ''): ApplicationStep => ({
    method: 'DELETE',
    path: `/api/v1/applications/${name}${query}`,
  });
  const admin = (step: ApplicationStep): ApplicationStep => ({ ...step, as: 'admin:login' });
  const finalizers = ['resources-finalizer.argocd.argoproj.io', 'other.example.com'];
  await compareApplications(t, 'delete', {
    places,
    config: accounts,
    secret: passwords,
    rbac: {
      'policy.csv': `p, alice, applications, get, */*, allow\np, alice, applications, delete, web/*, allow`,
    },
    objects: [
      ...objects,
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => application(name, { metadata: { finalizers } })),
      ...['h', 'i', 'j'].map((name) => application(name)),
    ],
    steps: [
      ...asEverybody(USERS, remove('shop')),
      admin(remove('a')),
      admin(remove('b', '?cascade=false')),
      admin(remove('c', '?cascade=true&propagationPolicy=background')),
      admin(remove('d', '?propagationPolicy=foreground')),
      admin(remove('e', '?propagationPolicy=nonsense')),
      admin(remove('f', '?cascade=false&propagationPolicy=background')),
      admin(remove('h', '?cascade=true')),
      admin(remove('i', '?cascade=false')),
      admin(remove('j', '?project=web')),
      admin(remove('nothing')),
    ],
  });
});
