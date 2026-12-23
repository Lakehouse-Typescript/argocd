/** Syncs, rollbacks and what sources say about themselves: the same as the original, whoever asks. */
import { test } from 'node:test';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import {
  accounts,
  application,
  finishOperations,
  guestbookRepository,
  passwords,
  prepareGuestbook,
  project,
} from './objects.ts';
import { asEverybody } from './programs.ts';
import { type Answer, type ApplicationScene, type ApplicationStep, compareApplications } from './scene.ts';

const repository = guestbookRepository();
const places = { '<repo>': repository.url };
const latest = repository.git('rev-parse', 'HEAD');
const first = repository.git('rev-parse', 'v1.0.0');

const source = { repoURL: '<repo>', path: 'guestbook', targetRevision: 'HEAD' };
const history = [
  { id: 1, revision: first, deployedAt: '2024-01-01T00:00:00Z', source },
  { id: 2, revision: latest, deployedAt: '2024-01-02T00:00:00Z', source: { ...source, path: 'other' } },
];
const sync = (revision: string) => ({ status: 'Synced', revision, comparedTo: { source, destination: {} } });
const multiple = {
  source: undefined,
  sources: [source, { repoURL: '<repo>', path: 'other', targetRevision: 'v1.0.0', name: 'second' }],
};
const windowOf = (kind: string, more: object = {}) => ({
  kind,
  schedule: '* * * * *',
  duration: '1h',
  applications: ['*'],
  ...more,
});

const objects: KubernetesObject[] = [
  project('closed', { syncWindows: [windowOf('deny')] }),
  project('manual', { syncWindows: [windowOf('deny', { manualSync: true })] }),
  project('open', { syncWindows: [windowOf('allow'), windowOf('allow', { applications: ['x'] })] }),
  application('guestbook', { status: { history, sync: sync(latest) } }),
  application('auto', {
    spec: { syncPolicy: { automated: { prune: true } } },
    status: { history, sync: sync(latest) },
  }),
  application('off', { spec: { syncPolicy: { automated: { enabled: false } } }, status: { history } }),
  application('closed', { spec: { project: 'closed' }, status: { history } }),
  application('manual', { spec: { project: 'manual' }, status: { history } }),
  application('open', { spec: { project: 'open' }, status: { history } }),
  application('lost', { spec: { project: 'missing' }, status: { history } }),
  application('multiple', {
    spec: multiple,
    status: {
      history: [
        { id: 5, revisions: [first, first], sources: multiple.sources, deployedAt: '2024-01-01T00:00:00Z' },
      ],
    },
  }),
  application('deleted', {
    metadata: {
      deletionTimestamp: '2024-01-01T00:00:00Z',
      finalizers: ['resources-finalizer.argocd.argoproj.io'],
    },
  }),
  {
    ...application('running', {
      status: {
        operationState: {
          phase: 'Running',
          message: '',
          operation: { sync: {} },
          startedAt: '2024-01-01T00:00:00Z',
        },
      },
    }),
    operation: { sync: { revision: 'x' }, initiatedBy: { username: 'somebody' } },
  },
  application('hydrated', {
    spec: {
      source: undefined,
      sourceHydrator: {
        drySource: { repoURL: '<repo>', path: 'guestbook', targetRevision: 'HEAD' },
        syncSource: { targetBranch: 'master', path: 'guestbook' },
      },
    },
  }),
];
const world: Omit<ApplicationScene, 'steps'> = {
  config: accounts,
  secret: passwords,
  places,
  objects,
  control: finishOperations,
  prepare: prepareGuestbook,
};

const post = (name: string, action: string, body: object): ApplicationStep => ({
  method: 'POST',
  path: `/api/v1/applications/${name}/${action}`,
  body,
});
const admin = (step: ApplicationStep): ApplicationStep => ({ ...step, as: 'admin:login' });

test('syncing', async (t) => {
  const service = (name: string): string =>
    JSON.stringify({ apiVersion: 'v1', kind: 'Service', metadata: { name } });
  const requests: [string, object][] = [
    ['guestbook', {}],
    ['guestbook', { revision: 'v1.0.0', dryRun: true, prune: true }],
    ['guestbook', { revision: 'nothing' }],
    [
      'guestbook',
      { revision: first, resources: [{ kind: 'Service', name: 'web' }], infos: [{ name: 'a', value: 'b' }] },
    ],
    ['guestbook', { manifests: [service('local')] }],
    ['guestbook', { manifests: [service('local')], dryRun: true }],
    ['guestbook', { manifests: ['not json'], dryRun: true }],
    [
      'guestbook',
      { strategy: { apply: { force: true } }, syncOptions: { items: ['Replace=true', 'Prune=false'] } },
    ],
    [
      'guestbook',
      {
        strategy: { hook: {} },
        retryStrategy: { limit: 3, backoff: { duration: '5s', factor: 2, maxDuration: '1m' } },
      },
    ],
    ['guestbook', { revisions: [first], sourcePositions: [1] }],
    ['guestbook', { project: 'other' }],
    ['auto', {}],
    ['auto', { revision: 'HEAD' }],
    ['auto', { revision: first }],
    ['auto', { revision: first, dryRun: true }],
    ['auto', { manifests: [service('local')] }],
    ['off', { revision: first }],
    ['closed', {}],
    ['manual', {}],
    ['open', {}],
    ['lost', {}],
    ['multiple', {}],
    ['multiple', { revisions: ['v1.0.0'], sourcePositions: [2] }],
    ['multiple', { revisions: ['HEAD', 'v1.0.0'], sourcePositions: [2, 1] }],
    ['multiple', { revisions: ['HEAD'], sourcePositions: [3] }],
    ['multiple', { revisions: ['HEAD'], sourcePositions: [1, 2] }],
    ['multiple', { revision: first }],
    ['deleted', {}],
    ['running', {}],
    ['hydrated', {}],
    ['nothing', {}],
  ];
  const rbac = {
    'policy.csv': `p, alice, applications, get, */*, allow
p, alice, applications, sync, */*, allow
p, bob, applications, get, */*, allow
p, bob, applications, sync, */*, allow
p, bob, applications, override, */*, allow`,
  };
  const steps = requests.map(([name, body]) => admin(post(name, 'sync', body)));
  // The original panics when a position has no revision.
  const message = 'source position 2 has no revision';
  const adjust = (answer: Answer): Answer =>
    JSON.stringify(answer.body).includes('index out of range')
      ? { ...answer, body: { code: 2, error: message, message } }
      : answer;
  await compareApplications(t, 'sync', { ...world, steps }, adjust);
  const few = requests.filter((_, index) => index % 3 !== 1);
  const restricted = {
    ...world,
    rbac,
    config: { ...accounts, 'application.sync.requireOverridePrivilegeForRevisionSync': 'true' },
    steps: asEverybody(['alice:login', 'bob:login'], ...few.map(([name, body]) => post(name, 'sync', body))),
  };
  await compareApplications(t, 'sync-restricted', restricted, adjust);
  await compareApplications(t, 'sync-without-replace', {
    ...world,
    flags: ['--sync-with-replace-allowed=false'],
    options: { syncWithReplaceAllowed: false },
    steps: [
      admin(post('guestbook', 'sync', { syncOptions: { items: ['Replace=true'] } })),
      admin(post('guestbook', 'sync', { syncOptions: { items: ['Replace=false'] } })),
    ],
  });
});

test('rolling back and ending operations', async (t) => {
  const steps = [
    post('guestbook', 'rollback', { id: 1 }),
    post('guestbook', 'rollback', { id: 1, prune: true, dryRun: true }),
    post('guestbook', 'rollback', { id: 7 }),
    post('guestbook', 'rollback', {}),
    post('auto', 'rollback', { id: 1 }),
    post('off', 'rollback', { id: 1 }),
    post('multiple', 'rollback', { id: 5 }),
    post('closed', 'rollback', { id: 1 }),
    post('deleted', 'rollback', { id: 1 }),
    post('running', 'rollback', { id: 1 }),
    post('nothing', 'rollback', { id: 1 }),
    { method: 'DELETE', path: '/api/v1/applications/running/operation' },
    { method: 'DELETE', path: '/api/v1/applications/off/operation' },
    { method: 'DELETE', path: '/api/v1/applications/nothing/operation' },
    ...['closed', 'manual', 'open', 'guestbook', 'lost', 'nothing'].map((name) => ({
      path: `/api/v1/applications/${name}/syncwindows`,
    })),
  ];
  await compareApplications(t, 'rollback', {
    ...world,
    rbac: {
      'policy.csv': `p, alice, applications, get, */*, allow
p, bob, applications, get, */*, allow
p, bob, applications, sync, */*, allow`,
    },
    steps: asEverybody(['admin:login', 'alice:login', 'bob:login'], ...steps),
  });
});

test('sources', async (t) => {
  const paths = [
    '/guestbook/manifests',
    '/guestbook/manifests?revision=v1.0.0',
    '/guestbook/manifests?revision=nothing',
    '/guestbook/manifests?project=other',
    '/guestbook/manifests?noCache=true',
    '/guestbook/manifests?revisions=v1.0.0&sourcePositions=1',
    '/multiple/manifests',
    '/multiple/manifests?revisions=v1.0.0&sourcePositions=1',
    '/multiple/manifests?revisions=v1.0.0&sourcePositions=0',
    '/multiple/manifests?revisions=v1.0.0&sourcePositions=9',
    '/lost/manifests',
    '/hydrated/manifests',
    `/guestbook/revisions/${latest}/metadata`,
    `/guestbook/revisions/${first}/metadata`,
    '/guestbook/revisions/HEAD/metadata',
    `/guestbook/revisions/${first}/metadata?sourceIndex=0&versionId=1`,
    `/guestbook/revisions/${first}/metadata?sourceIndex=0&versionId=9`,
    `/multiple/revisions/${first}/metadata?sourceIndex=1&versionId=5`,
    `/multiple/revisions/${first}/metadata?sourceIndex=1`,
    `/multiple/revisions/${first}/metadata?sourceIndex=7`,
    `/guestbook/revisions/${first}/chartdetails`,
    `/guestbook/revisions/${first}/ocimetadata`,
    '/guestbook?refresh=normal',
    '/guestbook?refresh=hard',
    '/multiple?refresh=hard',
    '/guestbook?refresh=nonsense',
    '/guestbook?refresh=',
    '/nothing?refresh=normal',
  ].map((path) => ({ path: `/api/v1/applications${path}` }));
  await compareApplications(t, 'sources', {
    ...world,
    rbac: { 'policy.csv': 'p, alice, applications, get, */guestbook, allow' },
    steps: asEverybody(['admin:login', 'alice:login', 'bob:login'], ...paths),
  });
});
