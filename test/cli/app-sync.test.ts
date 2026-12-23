import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { liveAnswers } from './support/live-world.ts';
import { type Answers, Failure, OpenStream } from './support/scripted-server.ts';
import { answers, apps, guestbook, multiSource } from './support/world.ts';

const random = new Random(SEED);

/** The original writes the changes of one moment in a random order. */
const sortChanges = (output: string): string =>
  output
    .replace(/(?:^\d{4}-.*\n)+/gm, (lines) => `${lines.slice(0, -1).split('\n').sort().join('\n')}\n`)
    .replace(/^(Duration: +)\d+h\d+m\d+s$/gm, '$1…');

const cases: Record<string, Case> = {};
const add = (args: readonly string[], more: Partial<Case> = {}): void => {
  cases[`${Object.keys(cases).length} ${args.join(' ')}`] = {
    args,
    answers: liveAnswers,
    hidesTimes: true,
    edit: sortChanges,
    ...more,
  };
};
const line = (text: string, more?: Partial<Case>): void => add(text.split(' '), more);

const FINISHED = '2024-05-01T10:00:20Z';
const running = {
  phase: 'Running',
  message: 'waiting for healthy state of apps/Deployment/guestbook-ui',
  startedAt: '2024-05-01T10:00:00Z',
  operation: { sync: { revision: 'abc' }, retry: {} },
};
const result = (message: string, more: object = {}) => ({
  revision: 'abc',
  source: guestbook.spec.source,
  resources: [
    {
      group: 'apps',
      version: 'v1',
      kind: 'Deployment',
      namespace: 'guestbook',
      name: 'guestbook-ui',
      status: 'Synced',
      message,
      hookPhase: 'Running',
      syncPhase: 'Sync',
      ...more,
    },
  ],
});

type Status = Partial<Record<keyof typeof guestbook.status, unknown>>;

/** The application at one moment. */
const at = (status: Status, more: object = {}, app: typeof guestbook = guestbook) => ({
  ...app,
  metadata: { ...app.metadata, resourceVersion: '5' },
  ...more,
  status: { ...app.status, ...status },
});
const resources = (status: string, health: string) =>
  guestbook.status.resources
    .slice(0, 2)
    .map((resource) => ({ ...resource, status, health: { status: health } }));

const queued = at({}, { operation: { sync: { revision: 'abc' } } });
const started = at({ operationState: running });
const applied = at({
  operationState: { ...running, syncResult: result('deployment.apps/guestbook-ui configured') },
  health: { status: 'Progressing' },
});
const finished = (phase: string, more: object = {}, reconciledAt = '2024-05-01T10:00:30Z') =>
  at({
    operationState: {
      ...running,
      phase,
      message: `finished: ${phase}`,
      finishedAt: FINISHED,
      syncResult: result('deployment.apps/guestbook-ui configured', more),
    },
    reconciledAt,
    sync: { ...guestbook.status.sync, status: phase === 'Succeeded' ? 'Synced' : 'OutOfSync' },
    health: { status: 'Healthy' },
    resources: resources(phase === 'Succeeded' ? 'Synced' : 'OutOfSync', 'Healthy'),
  });
const event = (application: object, type = 'MODIFIED') => ({ type, application });

/** The first `Get` is that of the command, then the application changes. */
const story = (states: readonly object[], more: Answers = {}): Partial<Case> => ({
  answers: () => ({
    ...liveAnswers,
    'ApplicationService/Sync': {},
    'ApplicationService/Rollback': {},
    'ApplicationService/Get': (_, call) => (call === 0 ? at({}) : (states[0] ?? at({}))),
    'ApplicationService/Watch': new OpenStream(states.map((state) => event(state))),
    ...more,
  }),
});
const usual = story([queued, started, applied, finished('Succeeded')]);

for (const format of ['wide', 'json', 'yaml', 'tree', 'tree=detailed', 'x', ''])
  add(['app', 'sync', 'guestbook', '-o', format], { ...usual, sortsOutput: format.startsWith('tree') });
line('app sync guestbook', usual);
for (const phase of ['Failed', 'Error']) line('app sync guestbook', story([started, finished(phase)]));
line('app sync guestbook --dry-run', story([started, finished('Failed')]));
line('app sync guestbook', story([started, finished('Succeeded', { status: 'PruneSkipped' })]));
const pruned = finished('Succeeded', { status: 'PruneSkipped' });
line(
  'app sync guestbook',
  story([started, { ...pruned, status: { ...pruned.status, sync: { status: 'OutOfSync' } } }]),
);
line(
  'app sync guestbook',
  story([started, finished('Succeeded', {}, '2024-05-01T10:00:10Z'), finished('Succeeded')]),
);
line('app sync guestbook --timeout 1', story([started, applied]));
line('app sync guestbook --timeout 1 -o json', story([started]));
line('app sync guestbook --resource apps:Deployment:guestbook-ui', usual);
line('app sync guestbook --resource apps:Deployment:guestbook/guestbook-ui --resource !:Service:*', usual);
line('app sync guestbook --resource :Secret:none', usual);
line('app sync guestbook --resource x', usual);
line('app sync guestbook', story([], { 'ApplicationService/Sync': new Failure('PermissionDenied', 'no') }));
line(
  'app sync guestbook',
  story([], {
    'ApplicationService/Watch': (_, call) =>
      call === 0 ? [] : new OpenStream([event(finished('Succeeded'))]),
  }),
);

const isolated: Answers = { ...liveAnswers, 'ApplicationService/Sync': {} };
for (const text of [
  '',
  'none',
  'guestbook shop',
  'argocd/guestbook -N other',
  '-l team=web',
  '--project default',
  '--project default --project platform -l x=y',
  'guestbook -l team=web',
  'guestbook shop -l team=web',
  'guestbook --revision v1 --strategy apply --force',
  'guestbook --strategy hook --force',
  'guestbook --strategy x',
  'guestbook --info a=b',
  'guestbook --info a',
  'guestbook --label app.kubernetes.io/instance=guestbook',
  'guestbook --label a=b',
  'guestbook --label a',
  'shop --revision v1',
  'shop --revisions v1 --source-positions 1',
  'shop --revisions v1 --source-names chart',
  'shop --revisions v1 --source-names none',
  'shop --revisions v1 --revisions v2 --source-positions 1',
  'shop --revisions v1 --source-positions 0',
  'shop guestbook --revisions v1 --source-positions 1',
  'shop --source-positions 1 --source-names chart',
  'shop --local .',
  'metrics --local .',
  'guestbook --local-repo-root .',
])
  add(['app', 'sync', '--async', ...(text === '' ? [] : text.split(' '))], {
    answers: isolated,
    otherCalls: text.includes('--local .') ? ['SettingsService/Get'] : [],
  });
line('app sync -l x=y --async', { answers: { ...isolated, 'ApplicationService/List': { items: [] } } });

const SYNC: Pool = {
  'apply-out-of-sync-only': [true, 'false'],
  'dry-run': [true],
  force: [true],
  prune: [true],
  replace: [true],
  'server-side': [true],
  revision: ['v1', ''],
  strategy: ['apply', 'hook', ''],
  resource: ['apps:Deployment:guestbook-ui', ':Service:*', '*:*:*', '!apps:*:*', 'apps:Deployment'],
  info: ['owner=web'],
  'retry-limit': ['3', '-1', '0'],
  'retry-refresh': [true],
  'retry-backoff-duration': ['10s', '1h', 'x'],
  'retry-backoff-max-duration': ['5m'],
  'retry-backoff-factor': ['3'],
  'app-namespace': ['argocd'],
};
for (let i = 0; i < 50; i++)
  add(['app', 'sync', 'guestbook', '--async', ...randomFlags(random, SYNC, 6)], { answers: isolated });

const missing = at({ health: { status: 'Missing' }, resources: resources('OutOfSync', 'Missing') });
const degraded = at({ health: { status: 'Degraded' }, resources: resources('Synced', 'Degraded') });
const healthy = finished('Succeeded');
const suspended = at({ health: { status: 'Suspended' }, resources: resources('Synced', 'Suspended') });
const waits: readonly (readonly [string, readonly object[]])[] = [
  ['', [queued, started, healthy]],
  ['--health', [missing, healthy]],
  ['--health', [missing, degraded, healthy]],
  ['--sync', [missing, degraded, healthy]],
  ['--degraded', [missing, degraded]],
  ['--suspended', [missing, suspended]],
  ['--suspended --health --sync', [missing, suspended, healthy]],
  ['--operation', [started, healthy]],
  ['--health --resource apps:Deployment:guestbook-ui', [missing, healthy]],
  ['--resource :Service:guestbook-ui --health --operation', [started, healthy]],
  ['--timeout 1', [missing]],
  ['--timeout 1 --health -o yaml', [missing]],
  ['--hydrated --timeout 1', [missing]],
  ['--delete --timeout 1', [missing]],
  ['-o json --sync', [missing, healthy]],
];
for (const [flags, states] of waits)
  line(`app wait guestbook ${flags}`.trim(), {
    ...story(states),
    answers: () => ({
      ...liveAnswers,
      'ApplicationService/Get': (_, call) => (call === 0 ? at({}) : missing),
      'ApplicationService/Watch': new OpenStream(states.map((state) => event(state))),
    }),
  });
const removal = {
  'ApplicationService/Watch': [event(started), event(started, 'DELETED')],
  'ApplicationService/Delete': {},
};
line('app wait guestbook --delete', { answers: { ...answers, ...removal } });
line('app wait guestbook --delete', {
  answers: { ...answers, 'ApplicationService/Get': new Failure('NotFound', 'gone') },
});
for (const text of [
  '',
  'none',
  '-l team=web --sync --timeout 1',
  'plug --health --sync',
  'plug plug --health',
  'guestbook --resource x',
  'argocd/plug -N other --health',
])
  line(`app wait ${text}`.trim(), {
    answers: { ...liveAnswers, 'ApplicationService/Watch': new OpenStream([]) },
  });
line('app wait -l x=y', { answers: { ...answers, 'ApplicationService/List': { items: apps.slice(4) } } });
const hydration = (phase: string, sha: string) => ({
  phase,
  drySHA: sha,
  sourceHydrator: {
    drySource: { repoURL: 'https://git.example.com/dry.git', path: 'app', targetRevision: 'main' },
    syncSource: { targetBranch: 'env/prod', path: 'app' },
  },
});
for (const [phase, sha] of [
  ['Hydrated', 'a'],
  ['Hydrated', 'b'],
  ['Hydrating', 'a'],
] as const)
  line('app wait dry --hydrated --timeout 1', {
    answers: {
      ...answers,
      'ApplicationService/Get': at(
        {},
        {},
        {
          ...guestbook,
          status: {
            ...guestbook.status,
            ...{
              sourceHydrator: {
                currentOperation: hydration(phase, sha),
                lastSuccessfulOperation: hydration('', 'a'),
              },
            },
          },
        },
      ),
      'ApplicationService/Watch': new OpenStream([]),
    },
  });

for (const text of [
  'guestbook',
  'guestbook 0',
  'guestbook 1 --prune',
  'guestbook 9',
  'guestbook x',
  'guestbook 0 -o json',
  'none',
  '',
  'guestbook 0 1',
  'guestbook 0 --timeout 9',
])
  line(`app rollback ${text}`.trim(), story([started, healthy]));
line('app rollback shop', { answers: { ...answers, 'ApplicationService/Get': multiSource } });
line(
  'app rollback guestbook 0',
  story([], { 'ApplicationService/Rollback': new Failure('FailedPrecondition', 'auto-sync') }),
);

for (const text of [
  'guestbook',
  '',
  'guestbook shop',
  'guestbook --cascade=false',
  '-l team=web',
  'guestbook -p background',
  'guestbook -p x -y',
  'guestbook --cascade -N argocd',
  'guestbook --wait',
  'argocd/guestbook -N other',
])
  line(`app delete ${text}`.trim(), { answers: { ...answers, ...removal } });
line('app delete guestbook', {
  answers: { ...answers, 'ApplicationService/Delete': new Failure('NotFound', 'gone') },
});
line('app delete -l x=y', { answers: { ...answers, 'ApplicationService/List': { items: [] } } });

for (const command of ['terminate-op', 'confirm-deletion'])
  for (const text of ['guestbook', '', 'none', 'a b', 'guestbook -N argocd'])
    line(`app ${command} ${text}`.trim(), {
      answers: {
        ...answers,
        'ApplicationService/TerminateOperation': ({ name }) =>
          name === 'none' ? new Failure('NotFound', 'none') : {},
        'ApplicationService/Update': guestbook,
      },
    });

compareWithOriginal('app-sync', cases);
