/** The sync engine compared with the original's on random applications in a simulated cluster. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { setOwn } from '../../src/json/index.ts';
import { type KubernetesObject, keyText, nameOf } from '../../src/kube/types.ts';
import { SyncOperation, type SyncOperationOptions } from '../../src/sync/engine.ts';
import { reconcile } from '../../src/sync/reconcile.ts';
import { isCompleted } from '../../src/sync/task.ts';
import type { PropagationPolicy, ResourceSyncResult, SyncState } from '../../src/sync/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { SimulatedCluster } from './simulated-cluster.ts';

const ORACLE = '/opt/oracle/bin/oracle-sync';
const REVISION = 'abcdef1234567';
const KINDS = [
  'v1 ConfigMap',
  'v1 Service',
  'apps/v1 Deployment',
  'batch/v1 Job',
  'v1 Pod',
  'rbac.authorization.k8s.io/v1 ClusterRole',
  'test.io/v1 Thing',
];
const HOOKS = [
  'PreSync',
  'Sync',
  'PostSync',
  'SyncFail',
  'Skip',
  'PreSync,PostSync',
  'Sync,SyncFail',
  'Sync,Skip',
  'Nonsense',
];
const HELM_HOOKS = ['pre-install', 'post-install,post-upgrade', 'test', 'crd-install', 'pre-upgrade'];
const POLICIES = ['HookSucceeded', 'HookFailed', 'BeforeHookCreation', 'HookSucceeded,HookFailed'];
const SYNC_OPTIONS = [
  'Prune=false',
  'Prune=confirm',
  'PruneLast=true',
  'Replace=true',
  'Force=true',
  'Validate=false',
  'ServerSideApply=true',
  'ServerSideApply=false',
  'SkipDryRunOnMissingResource=true',
];
const HEALTH = [
  'Healthy',
  'Progressing,Healthy',
  'Progressing,Progressing,Healthy',
  'Progressing,Degraded',
  'Degraded',
  'Suspended,Healthy',
  'Unknown',
  'Missing',
  'error',
];

interface Options {
  dryRun?: boolean;
  prune?: boolean;
  pruneLast?: boolean;
  pruneConfirmed?: boolean;
  force?: boolean;
  replace?: boolean;
  noValidate?: boolean;
  serverSideApply?: boolean;
  skipHooks?: boolean;
  skipDryRunOnMissingResource?: boolean;
  noMigration?: boolean;
  createNamespace?: boolean;
  defaultPruneOption?: string;
  propagationPolicy?: PropagationPolicy;
  onlyName?: string;
  unmodified?: string;
  waveError?: string;
  forbidden?: string;
}

interface Scenario {
  targets: KubernetesObject[];
  live: KubernetesObject[];
  steps: number;
  change?: { step: number; targets: KubernetesObject[] };
  terminate?: number;
  options: Options;
}

/** One object with random annotations. `hookRate` is the share of hooks. */
function randomObject(random: Random, index: number, hookRate: number): KubernetesObject {
  const annotations: Record<string, string> = {};
  const annotate = (rate: number, name: string, values: readonly string[]): void => {
    if (random.chance(rate)) setOwn(annotations, name, random.pick(values));
  };
  if (random.chance(hookRate)) {
    if (random.chance(0.8)) annotate(1, 'argocd.argoproj.io/hook', HOOKS);
    else annotate(1, 'helm.sh/hook', HELM_HOOKS);
    annotate(0.5, 'argocd.argoproj.io/hook-delete-policy', POLICIES);
    annotate(0.2, 'helm.sh/hook-weight', ['1', '-2']);
  }
  annotate(0.35, 'argocd.argoproj.io/sync-wave', ['-1', '1', '2', '5', 'x']);
  annotate(0.25, 'argocd.argoproj.io/sync-options', [...SYNC_OPTIONS, 'Replace=true, Force=true']);
  annotate(0.7, 'test.example.com/health', HEALTH);
  annotate(0.05, 'test.example.com/apply', ['fail', 'invalid']);
  annotate(0.05, 'test.example.com/update', ['fail']);
  annotate(0.05, 'test.example.com/delete', ['fail']);
  annotate(0.05, 'test.example.com/migrate', ['fail']);
  annotate(0.1, 'test.example.com/touch', ['true']);
  annotate(0.08, 'test.example.com/vanish', ['1', '2']);
  const [apiVersion, kind] = random.pick(KINDS).split(' ') as [string, string];
  const isGenerated = random.chance(0.15) && annotations['argocd.argoproj.io/hook'] !== undefined;
  const name = `${random.chance(0.03) ? 'hidden' : 'item'}-${index}`;
  return {
    apiVersion,
    kind,
    metadata: {
      ...(isGenerated ? { generateName: `${name}-` } : { name }),
      ...(random.chance(0.3) && { namespace: random.pick(['app', 'other']) }),
      ...(random.chance(0.1) && { finalizers: ['example.com/hold'] }),
      annotations,
    },
    ...(kind === 'Pod' && { spec: { containers: [{ name: 'main', image: 'nginx' }] } }),
  };
}

const definition = (random: Random): KubernetesObject => ({
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: {
    name: 'things.test.io',
    ...(random.chance(0.3) && { annotations: { 'argocd.argoproj.io/sync-wave': '3' } }),
  },
  spec: { group: 'test.io', names: { kind: 'Thing' } },
  status: { conditions: [{ type: 'Established', status: 'True' }] },
});

const namespaceObject = (name: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Namespace',
  metadata: { name },
});

/** Turns a wanted object into what an earlier sync left in the cluster. */
function asLive(random: Random, object: KubernetesObject): KubernetesObject {
  const { generateName: _, ...metadata } = object.metadata ?? {};
  const name = metadata.name ?? `old-${object.metadata?.generateName}`;
  const isClusterWide = ['Namespace', 'ClusterRole', 'CustomResourceDefinition'].includes(
    String(object.kind),
  );
  if (isClusterWide) delete metadata.namespace;
  else metadata.namespace ??= 'app';
  const finalizers = [
    ...(metadata.finalizers ?? []),
    ...(random.chance(0.3) ? ['argocd.argoproj.io/hook-finalizer'] : []),
  ];
  return {
    ...object,
    metadata: {
      ...metadata,
      name,
      uid: `${object.kind}-${name}`,
      resourceVersion: '7',
      ...(finalizers.length > 0 && { finalizers }),
      ...(random.chance(0.05) && finalizers.length > 0 && { deletionTimestamp: '2023-11-14T22:13:20Z' }),
      ...(random.chance(0.4) && {
        managedFields: [
          {
            manager: 'kubectl-client-side-apply',
            operation: random.pick(['Update', 'Apply'] as const),
            apiVersion: 'v1',
            fieldsType: 'FieldsV1',
            fieldsV1: { 'f:data': {} },
          },
        ],
      }),
    },
  };
}

function randomOptions(random: Random, names: readonly string[]): Options {
  const flag = (rate: number, name: keyof Options): object => (random.chance(rate) ? { [name]: true } : {});
  const choice = (rate: number, name: keyof Options, values: readonly string[]): object =>
    random.chance(rate) ? { [name]: random.pick(values) } : {};
  return {
    ...flag(0.08, 'dryRun'),
    ...flag(0.75, 'prune'),
    ...flag(0.15, 'pruneLast'),
    ...flag(0.3, 'pruneConfirmed'),
    ...flag(0.1, 'force'),
    ...flag(0.1, 'replace'),
    ...flag(0.1, 'noValidate'),
    ...flag(0.2, 'serverSideApply'),
    ...flag(0.1, 'skipHooks'),
    ...flag(0.4, 'skipDryRunOnMissingResource'),
    ...flag(0.1, 'noMigration'),
    ...flag(0.3, 'createNamespace'),
    ...choice(0.1, 'defaultPruneOption', ['confirm', 'false', 'true']),
    ...choice(0.2, 'propagationPolicy', ['Background', 'Orphan', 'Foreground']),
    ...choice(0.08, 'onlyName', names),
    ...choice(0.15, 'unmodified', names),
    ...choice(0.05, 'waveError', ['Sync/0', 'PreSync/0', 'Sync/1']),
    ...choice(0.05, 'forbidden', names),
  };
}

function randomScenario(random: Random): Scenario {
  const hookRate = random.pick([0, 0.2, 0.4, 0.8]);
  const objects = Array.from({ length: random.int(8) }, (_, index) => randomObject(random, index, hookRate));
  if (random.chance(0.4)) objects.splice(random.int(objects.length + 1), 0, definition(random));
  if (random.chance(0.3)) objects.push(namespaceObject(random.pick(['app', 'other'])));
  const stored = objects.filter(() => random.chance(0.45));
  const knowsThings = stored.some(({ kind }) => kind === 'CustomResourceDefinition');
  const live = stored
    .filter(({ kind }) => kind !== 'Thing' || knowsThings)
    .map((object) => asLive(random, object));
  if (random.chance(0.5) && !live.some((object) => nameOf(object) === 'app')) {
    live.push(asLive(random, namespaceObject('app')));
  }
  const targets = objects.filter(() => random.chance(0.8));
  const names = objects.map((object) => nameOf(object)).filter((name) => name !== '');
  return {
    targets,
    live,
    steps: 12,
    ...(random.chance(0.15) && {
      change: { step: 1 + random.int(3), targets: targets.filter(() => random.chance(0.8)) },
    }),
    ...(random.chance(0.15) && { terminate: 1 + random.int(3) }),
    options: names.length > 0 ? randomOptions(random, names) : {},
  };
}

async function runScenario(scenario: Scenario): Promise<unknown[]> {
  const { options } = scenario;
  const cluster = new SimulatedCluster(scenario.live);
  const steps: unknown[] = [];
  let state: SyncState = { phase: '', message: '', results: [] };
  for (let step = 0; step < scenario.steps; step++) {
    const isChanged = scenario.change !== undefined && step >= scenario.change.step;
    const targets = isChanged ? scenario.change!.targets : scenario.targets;
    const resources = reconcile(targets, cluster.live, 'app', cluster.isNamespaced);
    const modified = resources.resources.flatMap(({ live }): [string, boolean][] =>
      live === undefined ? [] : [[liveKey(live), nameOf(live) !== options.unmodified]],
    );
    const waves: string[] = [];
    cluster.log = [];
    const settings: SyncOperationOptions = {
      cluster,
      resources,
      revision: REVISION,
      namespace: 'app',
      state,
      startedAt: new Date(1_700_000_000_000),
      validate: !options.noValidate,
      ...(options.noMigration && { migrateFrom: false }),
      ...(options.onlyName !== undefined && { filter: (key) => key.name === options.onlyName }),
      ...(options.unmodified !== undefined && { modified: new Map(modified) }),
      ...(options.createNamespace && { prepareNamespace: (wanted, live) => (live ? undefined : wanted) }),
      healthOverride: cluster.health,
      checkPermission: (object, { namespaced }) => {
        if (nameOf(object) === options.forbidden) {
          throw new Error(`${nameOf(object)} is not permitted (namespaced: ${namespaced})`);
        }
      },
      onWave: (phase, wave, isLast) => {
        waves.push(`${phase}/${wave} ${isLast}`);
        if (options.waveError === `${phase}/${wave}`) throw new Error('wave failed');
      },
    };
    const flags = [
      'dryRun',
      'prune',
      'pruneLast',
      'pruneConfirmed',
      'force',
      'replace',
      'serverSideApply',
    ] as const;
    for (const flag of flags) if (options[flag]) settings[flag] = true;
    if (options.skipHooks) settings.skipHooks = true;
    if (options.skipDryRunOnMissingResource) settings.skipDryRunOnMissingResource = true;
    if (options.defaultPruneOption) settings.defaultPruneOption = options.defaultPruneOption;
    if (options.propagationPolicy) settings.propagationPolicy = options.propagationPolicy;

    const operation = new SyncOperation(settings);
    await (step > 0 && step === scenario.terminate ? operation.terminate() : operation.step());
    state = operation.state;
    assert.deepEqual(
      state.results.map(({ order }) => order),
      state.results.map((_, index) => index + 1),
    );
    steps.push(
      comparable({
        ...state,
        results: state.results.map(({ key, images: _, ...rest }) => ({ key: keyText(key), ...rest })),
        log: cluster.log,
        waves,
      }),
    );
    if (isCompleted(state.phase)) break;
    cluster.advance();
  }
  return steps;
}

const liveKey = (live: KubernetesObject): string => {
  const [group] = String(live.apiVersion).includes('/') ? String(live.apiVersion).split('/') : [''];
  return keyText({
    group: group ?? '',
    kind: String(live.kind),
    namespace: live.metadata?.namespace ?? '',
    name: nameOf(live),
  });
};

type Result = Omit<ResourceSyncResult, 'key' | 'images'> & { key: string };
type Step = {
  phase: string;
  message: string;
  results: Result[];
  log: string[];
  waves: string[];
};

/** The original adds the same context to some errors twice, and prints the key in one of them as a Go struct. */
const readable = (message: string): string =>
  message
    .replace(/(failed to \w+ resource: )\1/gi, '$1')
    .replace(/migration for \{(\S*) (\S+) (\S*) (\S+)\}/g, 'migration for $1/$2/$3/$4');

/** Leaves out what depends on the order of Go's maps and goroutines. */
function comparable(step: Step): unknown {
  const results = step.results
    .map(({ order: _, message, ...result }) => ({ ...result, message: readable(message) }))
    .sort((a, b) => (`${a.key}:${a.syncPhase}` < `${b.key}:${b.syncPhase}` ? -1 : 1));
  const [text, ...reasons] = readable(step.message).split(/reason: |[,\n]/);
  return { ...step, message: [text, ...reasons.sort()].join('|'), results, log: [...step.log].sort() };
}

test('steps of a sync are the same as in the original', async () => {
  const random = new Random(SEED);
  const scenarios = Array.from({ length: 3000 }, () => randomScenario(random));
  const answers = originalAnswers(
    'sync/scenarios',
    scenarios.map((p) => ({ op: 'sync', p })),
    ORACLE,
  );
  const different: { scenario: Scenario; actual: unknown; expected: unknown }[] = [];
  for (const [index, scenario] of scenarios.entries()) {
    const expected = ((answers[index]?.result ?? []) as Step[]).map(comparable);
    const actual = await runScenario(scenario);
    if (!isDeepStrictEqual(actual, expected)) different.push({ scenario, actual, expected });
  }
  if (different.length === 0) return;
  // The smallest scenario is the easiest to understand.
  different.sort((a, b) => JSON.stringify(a.scenario).length - JSON.stringify(b.scenario).length);
  const [first] = different;
  assert.deepEqual(
    first?.actual,
    first?.expected,
    `${different.length} differ, for example ${JSON.stringify(first?.scenario)}`,
  );
});
