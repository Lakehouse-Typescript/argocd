/** Compares rollouts in steps with the original: `RollingSync` and the deletion in reverse order. */
import { sortedKeys } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { Random, SEED } from '../support/conformance.ts';
import { appSet, compareScenarios, live, reconcile, template } from './scenarios.ts';
import type { Step, WorldInput, WorldOptions } from './world.ts';

const match = (key: string, operator: string, ...values: string[]): object => ({
  matchExpressions: [{ key, operator, values }],
});
const DEV = match('env', 'In', 'dev');
const PROD = match('env', 'In', 'prod', 'live');

const rolling = (steps: object[], rest: object = {}): object => ({
  strategy: { type: 'RollingSync', rollingSync: { steps }, ...rest },
});

/** An ApplicationSet whose Applications have the label `env` by their names, such as `dev1`. */
const rollout = (
  names: string[],
  spec: object,
  changes: { spec?: object; metadata?: object; status?: object } = {},
): KubernetesObject => ({
  ...appSet(
    {
      generators: [{ list: { elements: names.map((name) => ({ name, env: name.replace(/\d+$/, '') })) } }],
      template: template('{{name}}', changes.spec, { labels: { env: '{{env}}' } }),
      ...spec,
    },
    changes.metadata,
  ),
  ...(changes.status && { status: changes.status }),
});

type State = 'new' | 'synced' | 'outdated' | 'progressing' | 'failed' | 'broken';

/** What the application controller says about an Application. */
function state(kind: State, revision = 'one'): object {
  const sync = { revision, status: kind === 'outdated' || kind === 'failed' ? 'OutOfSync' : 'Synced' };
  const phase = kind === 'progressing' ? 'Running' : kind === 'failed' ? 'Failed' : 'Succeeded';
  const operationState = { phase, startedAt: '@now+30', operation: {} };
  switch (kind) {
    case 'new':
      return {
        sync: { status: 'OutOfSync', revision },
        health: { status: 'Missing' },
        reconciledAt: '@now+30',
      };
    case 'synced':
      return { sync, health: { status: 'Healthy' }, reconciledAt: '@now+30', operationState };
    case 'outdated':
      return { sync, health: { status: 'Healthy' }, reconciledAt: '@now+30' };
    case 'progressing':
      return { sync, health: { status: 'Progressing' }, reconciledAt: '@now+30', operationState };
    case 'failed':
      return { sync, health: { status: 'Degraded' }, reconciledAt: '@now+30', operationState };
    case 'broken':
      return {
        sync: { status: 'Unknown', revision },
        health: { status: 'Unknown' },
        reconciledAt: '@now+30',
        conditions: [{ type: 'InvalidSpecError', message: 'x' }],
      };
  }
}

const set = (name: string, status: object): Step => ({
  op: 'patch',
  kind: 'Application',
  name: `argocd/${name}`,
  object: { status },
});
const to = (kind: State, ...names: string[]): Step[] => names.map((name) => set(name, state(kind)));
const age = (seconds: number): Step => ({ op: 'age', name: 'argocd/guestbook', seconds });
const change = (object: KubernetesObject): Step => ({
  op: 'patch',
  kind: 'ApplicationSet',
  name: 'argocd/guestbook',
  object: { spec: object['spec'] } as object,
});

const progressive = (
  objects: KubernetesObject[],
  steps: (Step | 'reconcile')[],
  options: WorldOptions = {},
): WorldInput => reconcile(objects, steps, { options: { progressiveSyncs: true, ...options } });

const NAMES = ['dev1', 'dev2', 'prod1', 'prod2', 'prod3'];
const R = 'reconcile' as const;

const waiting = (application: string, extra: object = {}): object => ({
  application,
  status: 'Waiting',
  message: 'Application has pending changes, setting status to Waiting',
  step: '1',
  targetRevisions: ['one'],
  lastTransitionTime: '@now-60',
  ...extra,
});

/** One look at Applications with a known status. */
const transition = (status: object, application: object, spec: object = {}): WorldInput =>
  progressive(
    [
      rollout(['dev1'], rolling([DEV]), { status: { applicationStatus: [status] }, spec }),
      live('dev1', { metadata: { labels: { env: 'dev' } }, ...application }),
    ],
    [R, R],
  );

const REVERSE = { deletionOrder: 'Reverse' };
const REMOVE: Step = { op: 'delete', kind: 'ApplicationSet', name: 'argocd/guestbook' };
const automated = { syncPolicy: { automated: { prune: true, selfHeal: true } } };

compareScenarios('rollout', {
  'goes through all steps': progressive(
    [rollout(NAMES, rolling([DEV, { ...PROD, maxUpdate: 2 }]), { spec: automated })],
    [
      R, // creates all
      ...to('new', ...NAMES),
      R, // dev is pending
      R, // dev syncs
      ...to('progressing', 'dev1', 'dev2'),
      R,
      ...to('synced', 'dev1'),
      R,
      ...to('synced', 'dev2'),
      R, // dev is healthy, two of prod are pending
      R,
      ...to('failed', 'prod1'),
      R,
      ...to('synced', 'prod1', 'prod2'),
      R,
      R,
      ...to('synced', 'prod3'),
      R,
      R,
    ],
  ),
  'waits for the first step after a change': progressive(
    [rollout(NAMES, rolling([DEV, PROD]))],
    [
      R,
      ...to('synced', ...NAMES),
      R,
      ...NAMES.map((name) => set(name, state('outdated', 'two'))),
      R,
      R,
      set('dev1', state('synced', 'two')),
      set('dev2', state('synced', 'two')),
      R,
      R,
      R,
    ],
  ),
  'notices a changed spec': progressive(
    [rollout(NAMES, rolling([DEV, PROD]))],
    [
      R,
      ...to('synced', ...NAMES),
      R,
      change(rollout(NAMES, rolling([DEV, PROD]), { spec: { revisionHistoryLimit: 3 } })),
      R,
      R,
      ...to('synced', ...NAMES),
      R,
      R,
    ],
  ),
  'does not notice ignored and automatic differences': progressive(
    [
      rollout(
        ['dev1', 'dev2'],
        {
          ...rolling([DEV]),
          ignoreApplicationDifferences: [{ jsonPointers: ['/spec/source/targetRevision'] }],
        },
        { spec: automated },
      ),
    ],
    [
      R,
      ...to('synced', 'dev1', 'dev2'),
      R,
      {
        op: 'patch',
        kind: 'Application',
        name: 'argocd/dev1',
        object: { spec: { source: { targetRevision: 'fix' } } },
      },
      R,
      R,
    ],
  ),
  'does not compare with invalid rules': progressive(
    [
      rollout(['dev1'], { ...rolling([DEV]), ignoreApplicationDifferences: [{ jqPathExpressions: ['.['] }] }),
      live('dev1', { spec: { project: 'other' }, status: state('synced') }),
    ],
    [R, R],
  ),
  'waits for the grace period and refreshes Applications': progressive(
    [
      rollout(['dev1', 'dev2', 'dev3'], rolling([DEV]), {
        status: { applicationStatus: [waiting('dev1'), waiting('dev2'), waiting('dev3')] },
      }),
      live('dev1', { status: { ...state('outdated'), reconciledAt: '@now-300' } }),
      live('dev2', { status: { sync: { status: 'OutOfSync', revision: 'one' } } }),
      live('dev3', {
        metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } },
        status: { ...state('outdated'), reconciledAt: '@now-300' },
      }),
    ],
    [R, R, ...to('outdated', 'dev1', 'dev2', 'dev3'), R, R],
    { refreshGraceSeconds: 30 },
  ),
  'does not wait when the grace period is over': progressive(
    [
      rollout(['dev1'], rolling([DEV]), { status: { applicationStatus: [waiting('dev1')] } }),
      live('dev1', { status: state('outdated') }),
    ],
    [R, R],
    { refreshGraceSeconds: 30 },
  ),
  'waits within the grace period': progressive(
    [
      rollout(['dev1'], rolling([DEV]), {
        status: { applicationStatus: [waiting('dev1', { lastTransitionTime: '@now-10' })] },
      }),
      live('dev1', { status: state('outdated') }),
    ],
    [R, age(60), R, R],
    { refreshGraceSeconds: 60 },
  ),
  'pins several revisions': progressive(
    [
      rollout(['dev1'], rolling([DEV]), {
        spec: {
          source: null,
          sources: [
            { repoURL: 'https://git.example.com/a.git', path: 'a' },
            { repoURL: 'https://git.example.com/b.git', path: 'b' },
          ],
          syncPolicy: {
            retry: { limit: 2 },
            syncOptions: ['CreateNamespace=true'],
            automated: { enabled: false, prune: true },
          },
        },
      }),
    ],
    [R, set('dev1', { ...state('new'), sync: { status: 'OutOfSync', revisions: ['one', 'two'] } }), R, R],
  ),
  'leaves invalid Applications alone': progressive(
    [
      appSet({
        generators: [
          {
            list: {
              elements: [
                { name: 'dev1', project: 'default' },
                { name: 'dev2', project: 'none' },
              ],
            },
          },
        ],
        template: template('{{name}}', { project: '{{project}}' }, { labels: { env: 'dev' } }),
        ...rolling([DEV]),
      }),
      live('dev2', { status: state('new') }),
    ],
    [R, ...to('new', 'dev1'), R, R, R],
  ),

  // Single transitions
  'moves a pending Application on when it syncs': transition(waiting('dev1', { status: 'Pending' }), {
    status: state('progressing'),
  }),
  'moves a pending Application on after a sync': transition(waiting('dev1', { status: 'Pending' }), {
    status: state('synced'),
  }),
  'moves a pending Application on after a failure': transition(waiting('dev1', { status: 'Pending' }), {
    status: state('failed'),
  }),
  'moves a pending Application on when it is broken': transition(waiting('dev1', { status: 'Pending' }), {
    status: state('broken'),
  }),
  'ignores an earlier sync of a pending Application': transition(waiting('dev1', { status: 'Pending' }), {
    status: {
      ...state('synced'),
      operationState: { phase: 'Succeeded', startedAt: '@now-300', operation: {} },
    },
  }),
  'ignores a pending Application that nobody has looked at': transition(
    waiting('dev1', { status: 'Pending' }),
    { status: { ...state('progressing'), reconciledAt: '@now-300' } },
  ),
  'moves a pending Application on that was never reconciled': transition(
    waiting('dev1', { status: 'Pending' }),
    { status: { ...state('progressing'), reconciledAt: null } },
  ),
  'keeps a progressing Application that is not healthy': transition(
    waiting('dev1', { status: 'Progressing' }),
    { status: state('progressing') },
  ),
  'keeps a healthy Application': transition(waiting('dev1', { status: 'Healthy' }), {
    status: state('failed'),
  }),
  'starts again with another revision': transition(
    waiting('dev1', { status: 'Healthy', targetRevisions: ['zero'] }),
    { status: state('outdated') },
  ),
  'starts again with another revision and spec': transition(
    waiting('dev1', { status: 'Healthy', targetRevisions: ['zero'] }),
    { status: state('outdated') },
    { revisionHistoryLimit: 3 },
  ),
  'is healthy with another revision that is in sync': transition(
    waiting('dev1', { status: 'Progressing', targetRevisions: ['zero'] }),
    { status: state('synced') },
  ),

  // The configuration of steps
  'selects Applications for no step and for several': progressive(
    [
      rollout(
        ['dev1', 'qa1', 'prod1', 'live1'],
        rolling([DEV, PROD, match('env', 'NotIn', 'dev', 'qa'), match('none', 'In', 'x')]),
      ),
    ],
    [R, ...to('synced', 'dev1', 'qa1', 'prod1', 'live1'), R, R],
  ),
  'combines expressions': progressive(
    [
      rollout(
        ['dev1', 'qa1', 'prod1'],
        rolling([
          {
            matchExpressions: [
              { key: 'env', operator: 'NotIn', values: ['qa'] },
              { key: 'env', operator: 'In', values: ['dev', 'qa'] },
              { key: 'missing', operator: 'NotIn', values: ['x'] },
            ],
          },
          { matchExpressions: [] },
          {},
        ]),
      ),
    ],
    [R, R],
  ),
  'reports invalid operators': progressive(
    [
      rollout(
        ['dev1', 'dev2'],
        rolling([match('env', 'Exists'), match('env', 'in', 'dev'), match('none', 'Bad'), DEV]),
      ),
    ],
    [R, R],
  ),
  'reports one invalid operator': progressive(
    [rollout(['dev1', 'dev2'], rolling([match('env', 'Exists')]))],
    [R],
  ),
  'reports an empty step': progressive([rollout(['dev1'], rolling([DEV, PROD]))], [R]),
  'reports several empty steps': progressive([rollout(['dev1'], rolling([PROD, DEV, PROD]))], [R]),
  'has no steps': progressive(
    [rollout(['dev1'], rolling([]))],
    [R, change(rollout(['dev1'], rolling([DEV]))), R],
  ),
  'has only the type': progressive([rollout(['dev1'], { strategy: { type: 'RollingSync' } })], [R]),
  'updates all at once': progressive(
    [
      rollout(
        ['dev1'],
        { strategy: { type: 'AllAtOnce', rollingSync: { steps: [DEV] } } },
        {
          status: { applicationStatus: [waiting('dev1')] },
        },
      ),
    ],
    [R],
  ),
  'does not support rollouts': reconcile(
    [rollout(['dev1'], rolling([DEV], REVERSE), { status: { applicationStatus: [waiting('dev1')] } })],
    [R, R],
    { options: { progressiveSyncs: false } },
  ),
  'stops a rollout': progressive(
    [rollout(['dev1', 'prod1'], rolling([DEV, PROD]), { spec: automated })],
    [
      R,
      ...to('new', 'dev1', 'prod1'),
      R,
      change(rollout(['dev1', 'prod1'], { strategy: null }, { spec: automated })),
      R,
      R,
    ],
  ),
  ...Object.fromEntries(
    [
      0,
      1,
      3,
      100,
      -1,
      '0%',
      '10%',
      '34%',
      '50%',
      '100%',
      '-5%',
      '+50%',
      '00%',
      'x',
      '5',
      '1.5%',
      '99999999999999999999%',
      '%',
    ].map((maxUpdate) => [
      `updates ${maxUpdate} at a time`,
      progressive(
        [
          rollout(
            ['dev1', 'dev2', 'dev3', 'dev4', 'dev5', 'dev6', 'dev7'],
            rolling([{ ...DEV, maxUpdate }]),
            {
              status: {
                applicationStatus: [1, 2, 3, 4, 5, 6, 7].map((n) =>
                  waiting(`dev${n}`, n === 1 ? { status: 'Progressing' } : {}),
                ),
              },
            },
          ),
          ...[1, 2, 3, 4, 5, 6, 7].map((n) =>
            live(`dev${n}`, { metadata: { labels: { env: 'dev' } }, status: state('outdated') }),
          ),
        ],
        [R, R],
      ),
    ]),
  ),
  'reports several invalid limits': progressive(
    [
      rollout(
        ['dev1', 'prod1', 'prod2'],
        rolling([
          { ...DEV, maxUpdate: -1 },
          { ...PROD, maxUpdate: 'x' },
        ]),
        {
          status: { applicationStatus: [waiting('prod1', { step: '2' }), waiting('dev1')] },
        },
      ),
      live('dev1', { status: state('outdated') }),
      live('prod1', { status: state('outdated') }),
    ],
    [R],
  ),

  // Deletion
  'adds the finalizer for the deletion in reverse order': progressive(
    [
      rollout(['dev1'], rolling([DEV], { deletionOrder: 'reverse' }), {
        metadata: { finalizers: ['x.example.com/y'] },
      }),
    ],
    [R, R],
  ),
  'does not add the finalizer without steps': progressive([rollout(['dev1'], rolling([], REVERSE))], [R]),
  'deletes in reverse order': progressive(
    [
      rollout(['dev1', 'qa1', 'prod1'], rolling([DEV, match('env', 'In', 'qa'), PROD], REVERSE), {
        spec: {},
      }),
    ],
    [R, REMOVE, R, R, R, R, R, R],
  ),
  'waits for Applications that are being deleted': progressive(
    [
      rollout(['dev1', 'prod1'], rolling([DEV, PROD], REVERSE), {
        metadata: { finalizers: ['resources-finalizer.argocd.argoproj.io'] },
      }),
      live('dev1', {
        metadata: { labels: { env: 'dev' }, finalizers: ['resources-finalizer.argocd.argoproj.io'] },
      }),
      live('prod1', {
        metadata: { labels: { env: 'prod' }, finalizers: ['resources-finalizer.argocd.argoproj.io'] },
      }),
      live('other', { metadata: { finalizers: ['resources-finalizer.argocd.argoproj.io'] } }),
    ],
    [
      REMOVE,
      R,
      R,
      { op: 'patch', kind: 'Application', name: 'argocd/prod1', object: { metadata: { finalizers: null } } },
      R,
      R,
      { op: 'patch', kind: 'Application', name: 'argocd/dev1', object: { metadata: { finalizers: null } } },
      R,
      R,
    ],
  ),
  'lets the Applications live when it may not delete them': progressive(
    [
      rollout(['dev1', 'prod1'], rolling([DEV, PROD], REVERSE), {
        metadata: { finalizers: ['resources-finalizer.argocd.argoproj.io'] },
      }),
      live('dev1', { metadata: { labels: { env: 'dev' } } }),
    ],
    [REMOVE, R, R],
    { policy: 'create-update' },
  ),
});

// -----------------------------------------------------------------------------------------------------------------
// Random rollouts

const ENVIRONMENTS = ['dev', 'qa', 'prod'];

function randomSteps(random: Random): object[] {
  const expression = (): object => ({
    key: random.pick(['env', 'env', 'env', 'env', 'none']),
    operator: random.pick(['In', 'In', 'In', 'NotIn', 'NotIn', 'Exists']),
    values: ENVIRONMENTS.filter(() => random.chance(0.5)),
  });
  const orderly = random.chance(0.6);
  const count = orderly ? 3 : 1 + random.int(3);
  return Array.from({ length: count }, (_, index) => ({
    matchExpressions: orderly
      ? [{ key: 'env', operator: 'In', values: [ENVIRONMENTS[index]] }]
      : Array.from({ length: random.int(3) }, expression),
    ...(random.chance(0.4) && { maxUpdate: random.pick([1, 2, 0, -3, '50%', '10%', '0%', 'x']) }),
  }));
}

function randomRollout(random: Random): WorldInput {
  const all = ['dev1', 'dev2', 'prod1', 'prod2', 'qa1', 'qa2'];
  let names = all.filter(() => random.chance(0.75));
  let steps = randomSteps(random);
  let spec: object = random.chance(0.5) ? automated : {};
  const object = (): KubernetesObject => rollout(names, rolling(steps), { spec });
  const states: State[] = [
    'new',
    'synced',
    'synced',
    'synced',
    'outdated',
    'progressing',
    'failed',
    'broken',
  ];
  const existing = new Set<string>();
  const initial = object();
  const actions: (Step | 'reconcile')[] = [R];
  for (const name of names) existing.add(name);
  for (let turn = 0; turn < 9; turn++) {
    for (const name of [...existing]) {
      if (random.chance(0.4)) continue;
      const status = {
        ...state(random.pick(states), random.pick(['one', 'one', 'one', 'two'])),
        ...(random.chance(0.2) && { reconciledAt: random.pick([null, '@now-90']) }),
      };
      actions.push(set(name, status));
    }
    if (random.chance(0.3)) actions.push(age(random.pick([30, 60, 300])));
    if (random.chance(0.2)) {
      if (random.chance(0.4)) steps = randomSteps(random);
      if (random.chance(0.4)) spec = { ...spec, revisionHistoryLimit: random.int(3) + 1 };
      if (random.chance(0.4)) names = all.filter(() => random.chance(0.75));
      actions.push(change(object()));
    }
    actions.push(R);
    // Applications that are not generated any more are deleted at once, because they have no finalizer.
    existing.clear();
    for (const name of names) existing.add(name);
  }
  return progressive([initial], actions, { refreshGraceSeconds: random.pick([0, 0, 45]) });
}

const random = new Random(SEED);
const fuzz = Object.fromEntries(
  Array.from({ length: 40 }, (_, index) => [`random rollout ${index + 1}`, randomRollout(random)]),
);
compareScenarios(
  'random-rollouts',
  Object.fromEntries(sortedKeys(fuzz).map((name) => [name, fuzz[name] as WorldInput])),
);
