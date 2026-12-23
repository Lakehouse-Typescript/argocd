/** The sync engine compared with the original's on random applications in a simulated cluster. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { type KubernetesObject, keyText, nameOf } from '../../src/kube/types.ts';
import { SyncOperation, type SyncOperationOptions } from '../../src/sync/engine.ts';
import { reconcile } from '../../src/sync/reconcile.ts';
import { isCompleted } from '../../src/sync/task.ts';
import type { PropagationPolicy, ResourceSyncResult, SyncState } from '../../src/sync/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { asLive, definition, namespaceObject, randomObject } from './random-objects.ts';
import { SimulatedCluster } from './simulated-cluster.ts';

const ORACLE = '/opt/oracle/bin/oracle-sync';
const REVISION = 'abcdef1234567';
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
