/** Sync operations of applications compared with the original's `SyncAppState` in a simulated cluster. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application, OperationState } from '../../src/api/types.ts';
import { StateComparer } from '../../src/controller/compare.ts';
import { ApplicationSyncer } from '../../src/controller/sync.ts';
import { cloneJson, equalJson, isObject, type JsonObject, stringifyJson } from '../../src/json/index.ts';
import { type KubernetesObject, nameOf } from '../../src/kube/types.ts';
import { isCompleted } from '../../src/sync/task.ts';
import {
  applicationGenerator,
  HEALTH_OVERRIDES,
  REPO,
  SHA,
  SIMULATED,
  STARTED,
  some,
} from '../support/application-generator.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { configOf, type FakeRepo, fakePorts, type World } from '../support/fake-world.ts';
import { API_VERSIONS } from '../support/simulated-live.ts';
import { asLive, definition, namespaceObject } from '../sync/random-objects.ts';
import { SimulatedCluster } from '../sync/simulated-cluster.ts';

const random = new Random(SEED);

type Case = World & {
  state: OperationState;
  steps: number;
  terminate: number;
  change?: { step: number; manifests: string[] };
};

const OPTIONS = [
  'Validate=false',
  'PruneLast=true',
  'Replace=true',
  'ServerSideApply=true',
  'CreateNamespace=true',
  'ApplyOutOfSyncOnly=true',
  'RespectIgnoreDifferences=true',
  'SkipDryRunOnMissingResource=true',
  'FailOnSharedResource=true',
  'ClientSideApplyMigration=false',
  'Prune=confirm',
  'Prune=false',
  'PrunePropagationPolicy=background',
  'PrunePropagationPolicy=orphan',
];

const { maybe, wantedObject, liveObject, randomApplication, randomProject } = applicationGenerator(random);

function randomState(app: Application, objects: readonly KubernetesObject[]): OperationState {
  const selected = (): JsonObject[] =>
    objects
      .filter(() => random.chance(0.4))
      .map(({ apiVersion = '', kind, metadata }) =>
        some({
          group: apiVersion.includes('/') ? apiVersion.split('/')[0] : undefined,
          kind,
          name: metadata?.name ?? '',
          namespace: maybe(0.5, () => random.pick(['app', 'other'])),
        }),
      );
  const { source } = app.spec;
  const force = random.chance(0.3) ? { force: true } : {};
  const sync = some({
    revision: maybe(0.7, () => random.pick([SHA, 'main'])),
    revisions: maybe(app.spec.sources ? 0.7 : 0, () => [SHA, 'main']),
    prune: maybe(0.7, () => true),
    dryRun: maybe(0.07, () => true),
    syncStrategy: maybe(0.3, () => random.pick([{ apply: force }, { hook: force }, {}])),
    resources: maybe(0.15, selected),
    source: maybe(source ? 0.1 : 0, () => ({ ...source, path: 'elsewhere' })),
    sources: maybe(app.spec.sources ? 0.1 : 0, () => [app.spec.sources?.[0]]),
    manifests: maybe(0.05, () => [stringifyJson(namespaceObject('local'))]),
    syncOptions: maybe(0.8, () => OPTIONS.filter(() => random.chance(0.18))),
  });
  return {
    operation: some({
      sync: random.chance(0.98) ? sync : undefined,
      initiatedBy: random.pick([{}, { username: 'admin' }, { automated: true }]),
    }),
    phase: 'Running',
    startedAt: STARTED,
  } as unknown as OperationState;
}

function randomCase(): Case {
  const hookRate = random.pick([0, 0.2, 0.5]);
  const objects = Array.from({ length: random.int(7) }, (_, index) => wantedObject(index, hookRate));
  if (random.chance(0.3)) objects.splice(random.int(objects.length + 1), 0, definition(random));
  if (random.chance(0.2)) objects.push(namespaceObject(random.pick(['app', 'other'])));
  const stored = objects.filter(() => random.chance(0.6));
  const knowsThings = stored.some(({ kind }) => kind === 'CustomResourceDefinition');
  const live = stored.filter(({ kind }) => kind !== 'Thing' || knowsThings).map(liveObject);
  if (random.chance(0.4) && !live.some((object) => nameOf(object) === 'app'))
    live.push(asLive(random, namespaceObject('app')));
  const wanted = objects.filter(() => random.chance(0.85));
  const app = randomApplication();
  const repo: FakeRepo = {
    manifests: wanted.map(stringifyJson),
    revision: SHA,
    sourceType: 'Directory',
    ...(random.chance(0.03) ? { error: 'rpc error: code = Unknown desc = app path does not exist' } : {}),
    resolved: SHA,
  };
  const impersonation = maybe(0.15, () => random.pick(['enabled', 'enforced'] as const));
  return {
    app,
    project: randomProject(),
    settings: {
      labelKey: 'app.kubernetes.io/instance',
      trackingMethod: random.pick(['annotation', 'annotation', 'label']),
      installationId: '',
      excluded: [],
      selectors: {},
      overrides: HEALTH_OVERRIDES,
      aggregatedRoles: false,
      ...(impersonation ? { impersonation } : {}),
    },
    repos: { [REPO]: repo },
    live,
    liveError: random.chance(0.02) ? 'connection refused' : '',
    clusterScoped: [],
    unknown: [],
    state: randomState(app, objects),
    steps: 10,
    terminate: random.chance(0.12) ? 1 + random.int(3) : 0,
    ...(random.chance(0.1)
      ? {
          change: {
            step: 1 + random.int(2),
            manifests: wanted.filter(() => random.chance(0.8)).map(stringifyJson),
          },
        }
      : {}),
  };
}

interface Step {
  state: OperationState;
  log: string[];
  users: string[];
  history: JsonObject[];
  /** What is in the cluster after the step, by key. */
  objects: JsonObject;
}

async function runCase(entry: Case): Promise<Step[]> {
  const world = cloneJson(entry) as unknown as Case;
  world.settings = entry.settings;
  const ports = fakePorts(world);
  const cluster = new SimulatedCluster(world.live);
  const live = await ports.liveState.getCluster({ server: SIMULATED } as never);
  let users: string[] = [];
  let history: JsonObject[] = [];
  const common = {
    ...ports,
    database: {
      ...ports.database,
      getDestinationCluster: async () => ({ server: SIMULATED, name: 'sim', config: {} }) as never,
    },
    liveState: {
      getCluster: async () => ({
        ...live,
        server: SIMULATED,
        isNamespaced: cluster.isNamespaced,
        apiVersions: API_VERSIONS,
        operations: (_application: Application, user = '') => {
          users.push(user);
          return Object.assign(cluster, { dryRunApply: async () => ({}) });
        },
      }),
    },
  };
  const { app } = world;
  const syncer = new ApplicationSyncer({
    ...common,
    comparer: new StateComparer({ ...common, statusRefreshMs: 3_600_000, repoErrorGraceMs: 0 }),
    waveDelayMs: 0,
    saveHistory: async (_, entries) => {
      app.status = { ...app.status, history: entries } as NonNullable<Application['status']>;
      history.push({ status: { history: entries } });
    },
  });
  const steps: Step[] = [];
  let { state } = world;
  for (let step = 0; step < world.steps; step++) {
    if (step === world.change?.step) world.repos[REPO]!.manifests = world.change.manifests;
    if (step > 0 && step === world.terminate) state = { ...state, phase: 'Terminating' };
    cluster.log = [];
    users = [];
    history = [];
    world.live = [...cluster.live.values()];
    app.status = { ...app.status, operationState: state } as NonNullable<Application['status']>;
    state = await syncer.sync({ application: app, project: world.project, state });
    const objects = Object.fromEntries(cluster.live);
    steps.push(
      cloneJson({ state, log: [...cluster.log].sort(), users, history, objects }) as unknown as Step,
    );
    if (isCompleted(state.phase)) break;
    cluster.advance();
  }
  return steps;
}

/** Leaves out empty values, which the two languages write differently, and the current time. */
function dense(value: unknown, key = ''): unknown {
  if (key === 'deployedAt' && value !== STARTED) return 'now';
  if (Array.isArray(value)) return value.map((item) => dense(item));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .map(([name, item]) => [name, dense(item, name)])
      .filter(([, item]) => item && !(typeof item === 'object' && Object.keys(item as object).length === 0)),
  );
}

/** The original adds the same context to some errors twice, and prints the key in one of them as a Go struct. */
const readable = (message = ''): string =>
  message
    .replace(/(failed to \w+ resource: )\1/gi, '$1')
    .replace(/migration for \{(\S*) (\S+) (\S*) (\S+)\}/g, 'migration for $1/$2/$3/$4');

/** Sorts what has no order in the original. */
function comparable(step: Step): unknown {
  const { state } = step;
  const resources = (state.syncResult?.resources ?? [])
    .map((result) => ({ ...result, message: readable(result.message) }))
    .map(
      (result) =>
        [
          stringifyJson([result.group, result.kind, result.namespace, result.name, result.syncPhase]),
          result,
        ] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, result]) => result);
  // The original names one failed health check, in the random order of resources that are to be pruned.
  const [text, ...reasons] = readable(state.message)
    .replace(/(error setting app health: ).*/, '$1')
    .split(/reason: |[,;\n]/);
  return dense({
    ...step,
    state: {
      ...state,
      message: [text, ...reasons.sort()].join('|'),
      ...(state.syncResult ? { syncResult: { ...state.syncResult, resources } } : {}),
    },
  });
}

const cases = Array.from({ length: 800 }, randomCase);

describe('sync of an application', () => {
  it('goes through the same steps as in the original', async () => {
    const answers = originalAnswers(
      'controller/sync',
      cases.map(({ settings, ...world }) => ({ op: 'sync', p: { ...world, config: configOf(settings) } })),
      '/opt/oracle/bin/oracle-controller',
    );
    const failures: string[] = [];
    const seen = new Map<string, number>();
    for (const [index, entry] of cases.entries()) {
      const { result, error } = answers[index]!;
      assert.ok(!error, `case ${index}: ${error}`);
      const expected = (result as Step[]).map(comparable);
      const steps = await runCase(entry);
      const actual = steps.map(comparable);
      const last = steps.at(-1)?.state;
      const outcome = `${last?.phase}: ${(last?.message ?? '').slice(0, 40)}`;
      seen.set(outcome, (seen.get(outcome) ?? 0) + 1);
      if (equalJson(actual, expected)) continue;
      const step = expected.findIndex((value, at) => !equalJson(value, actual[at]));
      failures.push(
        `case ${index}, step ${step} of ${expected.length}: ${differences(actual[step], expected[step]).join('\n  ')}`,
      );
    }
    if (process.env.SEED)
      console.log(Object.fromEntries([...seen].sort(([, a], [, b]) => b - a).slice(0, 30)));
    assert.ok(failures.length === 0, `${failures.length} differ:\n${failures.slice(0, 8).join('\n')}`);
  });
});
