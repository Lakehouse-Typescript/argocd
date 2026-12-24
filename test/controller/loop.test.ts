/** The controller loop, driven step by step, compared with the original's queues and event handlers. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type {
  Application,
  ApplicationDestination,
  ApplicationTree,
  AppProject,
  ResourceDiff,
} from '../../src/api/types.ts';
import { instanceName } from '../../src/application/index.ts';
import { ResourceStore, storeKey } from '../../src/application/store.ts';
import type { ObjectReference } from '../../src/cluster/resource.ts';
import { ApplicationWriter } from '../../src/controller/application-writer.ts';
import type { SelfHealBackoff } from '../../src/controller/auto-sync.ts';
import { StateComparer } from '../../src/controller/compare.ts';
import { ApplicationDeleter } from '../../src/controller/deletion.ts';
import { eventLabels } from '../../src/controller/event-labels.ts';
import { ManifestLoader } from '../../src/controller/manifests.ts';
import { OperationRunner } from '../../src/controller/operation.ts';
import type { AppStateCache } from '../../src/controller/ports.ts';
import { ProjectCache } from '../../src/controller/project-cache.ts';
import { ApplicationReconciler, type Scheduler } from '../../src/controller/reconciler.ts';
import { ApplicationRefresher, type RefreshLevel } from '../../src/controller/refresh.ts';
import { ClusterSharding } from '../../src/controller/sharding.ts';
import { ApplicationSyncer } from '../../src/controller/sync.ts';
import { ControllerTriggers } from '../../src/controller/triggers.ts';
import {
  cloneJson,
  equalJson,
  isObject,
  type JsonObject,
  parseJson,
  stringifyJson,
} from '../../src/json/index.ts';
import { gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../../src/kube/types.ts';
import { getDestinationCluster } from '../../src/project/destinations.ts';
import { StatusError } from '../../src/settings/status-error.ts';
import { isCompleted } from '../../src/sync/task.ts';
import {
  applicationGenerator,
  HEALTH_OVERRIDES,
  REPO,
  SHA,
  SIMULATED,
  some,
} from '../support/application-generator.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { FakeApplications } from '../support/fake-applications.ts';
import { configOf, type FakeRepo, fakePorts, NAMESPACE, type World } from '../support/fake-world.ts';
import { simulatedLive } from '../support/simulated-live.ts';
import { asLive, definition, namespaceObject } from '../sync/random-objects.ts';
import { SimulatedCluster } from '../sync/simulated-cluster.ts';

const random = new Random(SEED);
const { maybe, wantedObject, liveObject, randomApplication, randomProject } = applicationGenerator(random);

const CASES = 400;
const RUN_CASES = Number(process.env.CONTROLLER_LOOP_CASES ?? 40);
/** Cases that run at the same time: some of them wait for a second before they try again. */
const CONCURRENCY = Number(process.env.CONTROLLER_LOOP_CONCURRENCY ?? 6);
const LATER_SHA = 'b'.repeat(40);
const TEAM = 'team-a';

/** Something that happens. The oracle has the same steps. */
interface LoopStep {
  do: string;
  key?: string;
  level?: number;
  /** For `lose`, which object. */
  seconds?: number;
  patch?: unknown;
  quiet?: boolean;
  repos?: Record<string, FakeRepo>;
  codes?: number[];
  verb?: string;
  managed?: Record<string, boolean>;
  ref?: ObjectReference;
  error?: string;
}

interface Case extends World {
  others: Application[];
  projects: AppProject[];
  /** Seconds. */
  selfHeal: number;
  backoff?: { initial: number; factor: number; cap: number };
  syncTimeout: number;
  refresh: number;
  hardRefresh: number;
  inlineHealth: boolean;
  namespaces: string[];
  /** Label keys that events get. */
  eventLabels: { include: string; exclude: string };
  steps: LoopStep[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Random cases. Texts such as `@-30` stand for the time 30 seconds ago.

const manifestsOf = (objects: readonly KubernetesObject[]): Record<string, FakeRepo> => ({
  [REPO]: { manifests: objects.map(stringifyJson), revision: SHA, sourceType: 'Directory', resolved: SHA },
});

function mainApplication(namespace: string): Application {
  const application = randomApplication();
  const { spec, metadata, status = {} } = application;
  const automated = some({
    enabled: maybe(0.1, () => random.chance(0.5)),
    prune: maybe(0.5, () => true),
    selfHeal: maybe(0.5, () => true),
    allowEmpty: maybe(0.2, () => true),
  });
  const syncPolicy = some({
    ...spec.syncPolicy,
    automated: maybe(0.5, () => automated),
    syncOptions: maybe(0.3, () => [
      random.pick(['CreateNamespace=true', 'PruneLast=true', 'Validate=false']),
    ]),
    retry: maybe(0.3, () =>
      some({
        limit: random.pick([-1, 1, 2]),
        refresh: maybe(0.3, () => true),
        backoff: maybe(0.7, () => ({ duration: '10s', factor: 2, maxDuration: '1m' })),
      }),
    ),
  });
  const next = { ...spec, syncPolicy };
  const { source, sources, destination, ignoreDifferences } = next;
  const isKnown = random.chance(0.6);
  return {
    ...application,
    metadata: {
      ...metadata,
      namespace,
      uid: 'uid-web',
      labels: { team: 'a', 'app.example.com/tier': 'gold' },
      ...some({
        finalizers: maybe(0.6, () => [
          random.pick([
            'resources-finalizer.argocd.argoproj.io',
            'resources-finalizer.argocd.argoproj.io/background',
            'resources-finalizer.argocd.argoproj.io/foreground',
            'example.com/other',
          ]),
          ...(random.chance(0.15) ? ['pre-delete-finalizer.argocd.argoproj.io'] : []),
          ...(random.chance(0.15)
            ? ['post-delete-finalizer.argocd.argoproj.io', 'post-delete-finalizer.argocd.argoproj.io/cleanup']
            : []),
        ]),
      }),
    },
    spec: next,
    status: {
      ...status,
      ...(isKnown
        ? some({
            reconciledAt: random.pick(['@-30', '@-30', '@-500', '@-5000']),
            sync: {
              status: random.pick(['Synced', 'OutOfSync', 'Unknown']),
              comparedTo: some({ source, sources, destination, ignoreDifferences }),
              ...(sources ? { revisions: [SHA, SHA] } : { revision: SHA }),
            },
            health: some({
              status: random.pick(['Healthy', 'Progressing', 'Missing']),
              lastTransitionTime: '@-600',
              message: maybe(0.2, () => 'old message'),
            }),
            resourceHealthSource: maybe(0.7, () => 'appTree'),
            operationState: maybe(0.4, () => randomOperationState()),
          })
        : {}),
    } as NonNullable<Application['status']>,
  };
}

function randomOperation(durations = ['10s', '20', 'x']): JsonObject {
  return some({
    sync: some({
      revision: maybe(0.6, () => random.pick([SHA, 'main'])),
      prune: maybe(0.7, () => true),
      dryRun: maybe(0.1, () => true),
      resources: maybe(0.1, () => [{ kind: 'ConfigMap', name: 'item-0' }]),
      syncOptions: maybe(0.3, () => [random.pick(['CreateNamespace=true', 'ApplyOutOfSyncOnly=true'])]),
    }),
    initiatedBy: random.pick([{ username: 'admin' }, { automated: true }]),
    retry: maybe(0.4, () =>
      some({
        limit: random.pick([-1, 1, 2]),
        refresh: maybe(0.5, () => true),
        backoff: maybe(0.8, () => ({ duration: random.pick(durations), maxDuration: '1m' })),
      }),
    ),
  });
}

function randomOperationState(): JsonObject {
  const finishedAt = maybe(0.7, () => random.pick(['@-10', '@-100']));
  return some({
    // The original asks for no refresh when it cannot tell when the next attempt is due.
    operation: randomOperation(finishedAt ? ['10s', '20'] : undefined),
    phase: random.pick(['Succeeded', 'Succeeded', 'Failed', 'Error', 'Running', 'Terminating']),
    startedAt: random.pick(['@-20', '@-200']),
    finishedAt,
    message: 'as before',
    retryCount: maybe(0.2, () => 1),
    syncResult: maybe(0.7, () => ({ revision: SHA, source: { repoURL: REPO, path: 'guestbook' } })),
  });
}

function otherApplication(name: string, namespace: string, target: string): Application {
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: { name, namespace, uid: `uid-${name}` },
    spec: {
      project: random.pick(['default', 'default', 'extra', '']),
      destination: { server: SIMULATED, namespace: target },
      source: { repoURL: REPO, path: name },
    },
  } as unknown as Application;
}

const child = (parent: KubernetesObject, index: number): KubernetesObject => {
  const { apiVersion = '', kind = '' } = parent;
  const name = `${nameOf(parent)}-pod-${index}`;
  const health = random.pick(['Healthy', 'Progressing,Healthy', 'Degraded', '']);
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name,
      namespace: namespaceOf(parent) || 'app',
      uid: `Pod-${name}`,
      resourceVersion: '3',
      annotations: { 'test.example.com/health': health },
      ownerReferences: [{ apiVersion, kind, name: nameOf(parent), uid: parent.metadata?.uid ?? '' }],
    },
    spec: { image: `nginx:${index}` },
  };
};

const orphan = (index: number): KubernetesObject => ({
  apiVersion: 'v1',
  kind: random.pick(['ConfigMap', 'Service']),
  metadata: {
    name: random.pick([`orphan-${index}`, 'kube-root-ca.crt', `ignored-${index}`]),
    namespace: random.pick(['app', 'app', 'other']),
    uid: `orphan-${index}`,
    resourceVersion: '1',
  },
});

const extraProject = (): AppProject =>
  ({
    metadata: some({
      name: 'extra',
      namespace: NAMESPACE,
      labels: { team: 'x' },
      finalizers: maybe(0.8, () => ['resources-finalizer.argocd.argoproj.io']),
    }),
    spec: some({
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      clusterResourceWhitelist: [{ group: '*', kind: '*' }],
      orphanedResources: maybe(0.5, () => ({ warn: true })),
      sourceNamespaces: maybe(0.5, () => ['team-*']),
    }),
  }) as unknown as AppProject;

/** What people do to the main application. */
function randomPatch(objects: readonly KubernetesObject[]): JsonObject {
  const annotate = (values: JsonObject): JsonObject => ({ metadata: { annotations: values } });
  return random.pick<() => JsonObject>([
    () => ({ operation: randomOperation() }),
    () => ({ operation: randomOperation() }),
    () => ({ operation: randomOperation() }),
    () =>
      annotate(
        some({
          'argocd.argoproj.io/refresh': random.pick(['normal', 'hard', 'nonsense']),
          'argocd.argoproj.io/refresh-timestamp': maybe(0.5, () => random.pick(['first', 'second'])),
        }),
      ),
    () => ({ spec: { syncPolicy: { automated: random.pick([null, {}, { selfHeal: true, prune: true }]) } } }),
    () => ({ spec: { source: { targetRevision: random.pick(['v2', 'main']) } } }),
    () => ({ spec: { destination: { namespace: random.pick(['other', 'app']) } } }),
    () => ({ spec: { destination: { server: random.pick([SIMULATED, 'https://unknown.example.com']) } } }),
    () => ({ spec: { project: random.pick(['default', 'extra', 'missing']) } }),
    () => ({ spec: { ignoreDifferences: [{ kind: 'ConfigMap', jsonPointers: ['/data'] }] } }),
    () => annotate({ 'argocd.argoproj.io/skip-reconcile': random.pick(['true', null]) }),
    () => annotate({ 'link.argocd.argoproj.io/docs': 'https://docs.example.com' }),
    () => ({
      metadata: { finalizers: [random.pick(['resources-finalizer.argocd.argoproj.io', 'example.com/x'])] },
    }),
    () => ({
      operation: { sync: { prune: true, resources: [{ kind: 'ConfigMap', name: nameOf(objects[0]) }] } },
    }),
  ])();
}

function objectStep(main: Application, live: readonly KubernetesObject[]): LoopStep {
  const instance = instanceName(main, NAMESPACE);
  const isSelf = random.chance(0.1);
  const object = live.length > 0 ? random.pick(live) : namespaceObject('app');
  return {
    do: 'object',
    managed: random.pick([
      { [instance]: true },
      { [instance]: false },
      { [instance]: true, other: false },
      {},
      {},
      { unknown: true },
    ]),
    ref: isSelf
      ? {
          apiVersion: 'argoproj.io/v1alpha1',
          kind: 'Application',
          name: 'web',
          namespace: main.metadata.namespace ?? '',
          uid: 'uid-web',
        }
      : {
          apiVersion: object.apiVersion ?? '',
          kind: gvkOf(object).kind,
          name: nameOf(object),
          namespace: namespaceOf(object),
          uid: object.metadata?.uid ?? '',
        },
  };
}

function randomSteps(
  main: Application,
  wanted: readonly KubernetesObject[],
  live: readonly KubernetesObject[],
): LoopStep[] {
  const steps: LoopStep[] = [];
  const add = (...more: LoopStep[]): void => void steps.push(...more);
  const run = (): void => {
    add({ do: 'operate' });
    for (let count = random.int(3); count > 0; count--) add({ do: 'advance' }, { do: 'operate' });
    if (random.chance(0.6)) add({ do: 'refresh', level: random.int(4) });
  };
  const changedRepos = (): Record<string, FakeRepo> => {
    const repos = manifestsOf(wanted.filter(() => random.chance(0.8)));
    const repo = repos[REPO]!;
    if (random.chance(0.3)) repo.error = 'rpc error: code = Unknown desc = app path does not exist';
    if (random.chance(0.5)) Object.assign(repo, { revision: LATER_SHA, resolved: LATER_SHA });
    return repos;
  };
  // The original adds the finalizers for these hooks one after the other, so another request would fail there.
  const savesFinalizersTwice = /PreDelete|PostDelete|-delete-finalizer/.test(stringifyJson([wanted, main]));
  const choices: [weight: number, add: () => void][] = [
    [6, () => add(some({ do: 'refresh', level: maybe(0.8, () => random.int(4)) }) as unknown as LoopStep)],
    [
      1,
      () => add({ do: 'refresh', key: random.pick([`${NAMESPACE}/other`, `${NAMESPACE}/gone`]), level: 2 }),
    ],
    [3, run],
    [2, () => add({ do: 'advance' })],
    [2, () => add({ do: 'watch' })],
    [
      1,
      () =>
        add(
          {
            do: 'terminate',
            patch: { status: { operationState: { phase: 'Terminating' } } },
            quiet: random.chance(0.5),
          },
          { do: 'operate' },
        ),
    ],
    [
      6,
      () => {
        const patch = randomPatch(wanted);
        // The original does not notice that automated syncs were turned on if it has just written the application.
        // It does not notice an operation of an application that is being deleted either until the watch reports it.
        const mustReport = stringifyJson(patch).includes('automated') || 'operation' in patch;
        const quiet = !mustReport && random.chance(0.15);
        add({ do: 'patch', patch, quiet });
        if ('operation' in patch) run();
        else if (random.chance(0.6)) add({ do: 'refresh' });
      },
    ],
    [1.5, () => add({ do: 'repos', repos: changedRepos() }, { do: 'refresh', level: 2 })],
    [0.3, () => add({ do: 'live', error: random.pick(['connection refused', '']) })],
    [
      1,
      () =>
        add({ do: 'age', seconds: random.pick([10, 60, 600]) }, { do: random.pick(['refresh', 'operate']) }),
    ],
    [1.5, () => add(objectStep(main, live))],
    [
      2,
      () => {
        // An object that somebody deletes comes back, after longer and longer pauses.
        add(
          { do: 'patch', patch: { spec: { syncPolicy: { automated: { selfHeal: true } } } } },
          { do: 'refresh', level: 2 },
          { do: 'operate' },
        );
        for (let count = 2 + random.int(4); count > 0; count--) {
          if (random.chance(0.4)) add({ do: 'advance' }, { do: 'operate' });
          add({ do: 'lose', seconds: random.int(20) }, { do: 'refresh', level: 1 + random.int(2) });
          add({ do: 'operate' });
        }
      },
    ],
    [
      1,
      () =>
        add(
          // The original writes finalizers again until the watch reports them, and that write would fail instead.
          { do: 'watch' },
          {
            do: 'fail',
            verb: random.pick([...(savesFinalizersTwice ? [] : ['patch', 'patch']), 'get', 'update']),
            codes: [random.pick([409, 422, 500, 413])],
          },
          { do: random.pick(['refresh', 'operate']), level: 3 },
        ),
    ],
    [
      0.7,
      () => {
        add(
          { do: 'delete', quiet: random.chance(0.3) },
          { do: random.pick(['operate', 'operate', 'refresh']) },
        );
        for (let count = random.int(4); count > 0; count--) add({ do: 'advance' }, { do: 'operate' });
      },
    ],
    [
      0.7,
      () => {
        const name = random.pick(['default', 'extra']);
        add(
          { do: 'deleteProject', key: `${NAMESPACE}/${name}` },
          { do: 'project', key: `${NAMESPACE}/${name}` },
        );
      },
    ],
    [
      0.7,
      () => {
        const patch = random.pick([
          { spec: { orphanedResources: { warn: true, ignore: [{ kind: 'Config*', name: 'ignored-*' }] } } },
          { spec: { orphanedResources: null } },
          { spec: { destinations: [{ server: '*', namespace: 'other' }] } },
          {
            spec: {
              syncWindows: [{ kind: 'deny', schedule: '* * * * *', duration: '1h', applications: ['*'] }],
            },
          },
        ]);
        add(
          { do: 'patchProject', key: `${NAMESPACE}/default`, patch },
          { do: 'refresh', level: random.int(4) },
        );
      },
    ],
  ];
  const total = choices.reduce((sum, [weight]) => sum + weight, 0);
  if (random.chance(0.7)) add({ do: 'refresh', level: random.int(4) });
  while (steps.length < 14) {
    let position = random.next() * total;
    for (const [weight, choose] of choices) {
      position -= weight;
      if (position > 0) continue;
      choose();
      break;
    }
  }
  return steps;
}

function randomCase(): Case {
  const namespace = random.chance(0.8) ? NAMESPACE : TEAM;
  const app = mainApplication(namespace);
  const instance = instanceName(app, NAMESPACE);
  const objects = Array.from({ length: random.int(6) }, (_, index) => {
    const object = wantedObject(index, 0.25);
    if (random.chance(0.12))
      object.metadata!.annotations!['argocd.argoproj.io/hook'] = random.pick(['PreDelete', 'PostDelete']);
    return object;
  });
  if (random.chance(0.2)) objects.unshift(definition(random));
  const stored = objects.filter(() => random.chance(0.6));
  const knowsThings = stored.some(({ kind }) => kind === 'CustomResourceDefinition');
  const live = stored
    .filter(({ kind }) => kind !== 'Thing' || knowsThings)
    .map((object) => {
      const text = stringifyJson(liveObject(object));
      return parseJson(text.replace('"web:', `"${instance}:`)) as KubernetesObject;
    });
  for (const object of [...live]) if (random.chance(0.4)) live.push(child(object, live.length));
  if (random.chance(0.5)) live.push(orphan(1), orphan(2));
  if (random.chance(0.5) && !live.some((object) => nameOf(object) === 'app'))
    live.push(asLive(random, namespaceObject('app')));
  const names = new Set<string>();
  const uniqueLive = live.filter((object) => {
    const key = `${gvkOf(object).kind}/${namespaceOf(object)}/${nameOf(object)}`;
    return !names.has(key) && names.add(key);
  });
  const wanted = objects.filter(() => random.chance(0.85));
  const project = randomProject();
  project.metadata = { ...project.metadata, labels: { team: 'project', stage: 'test' } };
  if (random.chance(0.4))
    project.spec.orphanedResources = random.pick([
      { warn: true },
      { warn: true, ignore: [{ name: 'ignored-*' }] },
      {},
    ]);
  if (random.chance(0.8)) project.spec.sourceNamespaces = ['team-*'];
  if (random.chance(0.5)) project.metadata.finalizers = ['resources-finalizer.argocd.argoproj.io'];
  // With steps of 14 seconds, nothing is due at nearly the same moment as it is looked at.
  const backoff = maybe(0.5, () => ({ initial: 35, factor: 3, cap: 203 }));
  const impersonation = maybe(0.15, () => random.pick(['enabled', 'enforced'] as const));
  return {
    app,
    others: [
      otherApplication('other', NAMESPACE, 'app'),
      ...(random.chance(0.3) ? [otherApplication('lone', random.pick([TEAM, 'elsewhere']), 'other')] : []),
    ],
    project,
    projects: random.chance(0.6) ? [extraProject()] : [],
    settings: {
      labelKey: 'app.kubernetes.io/instance',
      trackingMethod: 'annotation',
      installationId: '',
      excluded: [],
      selectors: {},
      overrides: HEALTH_OVERRIDES,
      aggregatedRoles: false,
      ...(impersonation ? { impersonation } : {}),
    },
    repos: manifestsOf(wanted),
    live: uniqueLive,
    liveError: random.chance(0.03) ? 'connection refused' : '',
    clusterScoped: [],
    unknown: [],
    selfHeal: random.pick([0, 7, 105]),
    ...(backoff ? { backoff } : {}),
    syncTimeout: random.pick([0, 0, 0, 101]),
    refresh: random.pick([91, 1000]),
    hardRefresh: random.pick([0, 0, 2000]),
    inlineHealth: random.chance(0.4),
    namespaces: ['team-*'],
    eventLabels: random.pick([
      { include: '', exclude: '' },
      { include: 'team,app.*', exclude: '' },
      { include: '*', exclude: 'stage' },
    ]),
    steps: randomSteps(app, wanted, uniqueLive),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The same steps with our controller

/** Everything that can be seen after a step. */
interface Outcome {
  apps: Record<string, Application>;
  store: Record<string, Application>;
  projects: JsonObject[];
  tree?: ApplicationTree | undefined;
  managed?: ResourceDiff[] | undefined;
  events: JsonObject[];
  log: string[];
  users: string[];
  live: string[];
  calls: string[];
  requested: Record<string, number>;
}

const DAY = 86_400;
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g;
const inSeconds = (text: string): number => (Date.parse(text) - Date.now()) / 1000;
const timeText = (time: number): string => new Date(time).toISOString().replace(/\.\d+/, '');
const timeIn = (seconds: number): string => timeText(Date.now() + seconds * 1000);

const mapText = <T>(value: T, change: (text: string) => string): T =>
  parseJson(change(stringifyJson(value))) as T;
const absolute = (text: string): string =>
  text.replace(/@-?\d+\b/g, (match) => timeIn(Number(match.slice(1))));
const relative = (text: string): string =>
  text.replace(TIME, (match) => {
    const seconds = inSeconds(match);
    return Math.abs(seconds) > DAY ? match : `@${Math.round(seconds)}`;
  });
const afterText = (afterMs: number | undefined): string =>
  afterMs === undefined ? 'soon' : `@${Math.round(Math.max(0, afterMs) / 1000)}`;

/** The actual outcome with the times of the expected one where they are nearly the same. */
function withTimesOf(expected: unknown, actual: unknown): unknown {
  if (typeof actual === 'string' && typeof expected === 'string') {
    const wanted = expected.match(/@-?\d+\b/g) ?? [];
    return actual.replace(/@-?\d+\b/g, (found) => {
      const candidate = wanted.shift() ?? found;
      return Math.abs(Number(found.slice(1)) - Number(candidate.slice(1))) <= 9 ? candidate : found;
    });
  }
  if (Array.isArray(actual) && Array.isArray(expected))
    return actual.map((item, index) => withTimesOf(expected[index], item));
  if (isObject(actual) && isObject(expected))
    return mapValues(actual, (value, key) => withTimesOf(expected[key], value));
  return actual;
}
/** Names of hooks can end with the time at which the operation has started. */
const withoutUnixTimes = (text: string): string => text.replace(/-1\d{9}\b/g, '-started');
const shifted = (text: string, seconds: number): string =>
  text.replace(TIME, (match) =>
    Math.abs(inSeconds(match)) > DAY ? match : timeText(Date.parse(match) - seconds * 1000),
  );

/** Writes down what the queues get. */
class RecordingScheduler implements Scheduler {
  calls: string[] = [];
  readonly requested = new Map<string, RefreshLevel>();

  requestRefresh(key: string, level?: RefreshLevel, afterMs?: number): void {
    const after = afterText(afterMs);
    if (level !== undefined && afterMs !== undefined) {
      this.calls.push(`compare ${key}/${level} ${after}`);
      return;
    }
    if (level !== undefined && level >= (this.requested.get(key) ?? 0)) this.requested.set(key, level);
    this.calls.push(`refresh ${key} ${after}`);
  }

  takeRequest(key: string): RefreshLevel | undefined {
    const level = this.requested.get(key);
    this.requested.delete(key);
    return level;
  }

  enqueueOperation(key: string, afterMs?: number): void {
    this.calls.push(`operate ${key} ${afterText(afterMs)}`);
  }

  enqueueProject(key: string, afterMs?: number): void {
    this.calls.push(`project ${key} ${afterText(afterMs)}`);
  }
}

/** One controller with everything around it. */
class Loop {
  readonly #entry: Case;
  readonly #client = new FakeApplications();
  readonly #store = new ResourceStore<Application>();
  /** What the controller knows about projects. */
  readonly #projects = new ResourceStore<AppProject>();
  readonly #scheduler = new RecordingScheduler();
  readonly #cluster: SimulatedCluster;
  readonly #cache: AppStateCache;
  readonly #reconciler: ApplicationReconciler;
  readonly #triggers: ControllerTriggers;
  #events: JsonObject[] = [];
  #users: string[] = [];

  constructor(given: Case) {
    const entry = mapText({ ...given, settings: undefined }, absolute) as unknown as Case;
    entry.settings = given.settings;
    this.#entry = entry;
    this.#cluster = new SimulatedCluster(entry.live);
    const base = fakePorts(entry);
    const { settings } = base;
    const live = simulatedLive({
      cluster: this.#cluster,
      settings,
      failure: () => entry.liveError,
      onUser: (user) => this.#users.push(user),
    });
    let tree: ApplicationTree | undefined;
    let managed: ResourceDiff[] | undefined;
    const main = instanceName(entry.app, NAMESPACE);
    const cache: AppStateCache = {
      getManagedResources: async (name) => (name === main ? managed : undefined),
      setManagedResources: async (name, resources) => {
        if (name === main) managed = resources && [...resources];
      },
      getResourcesTree: async () => tree,
      setResourcesTree: async (name, next) => {
        if (name === main) tree = next;
      },
      invalidate: () => undefined,
    };
    this.#cache = cache;
    const simulated = { server: SIMULATED, name: 'sim', config: {} } as never;
    const clusters = {
      getCluster: (server: string) => {
        if (server === SIMULATED) return simulated;
        throw new StatusError('NotFound', `cluster "${server}" not found`);
      },
      getClusterServersByName: () => [],
    };
    const database = {
      ...base.database,
      ...clusters,
      getDestinationCluster: async (destination: ApplicationDestination) =>
        getDestinationCluster(destination, clusters),
    };
    const projectSource = new ProjectCache({
      namespace: NAMESPACE,
      findProject: (name) => this.#projects.get(`${NAMESPACE}/${name}`),
      getGlobalProjectsSettings: () => [],
      getProjectRepositories: () => [],
      getProjectClusters: () => [],
    });
    this.#projects.onChange(() => projectSource.invalidate());
    const common = { ...base, database, cache, liveState: { getCluster: async () => live } };
    const labels = {
      getIncludeEventLabelKeys: () => split(entry.eventLabels.include),
      getExcludeEventLabelKeys: () => split(entry.eventLabels.exclude),
    };
    const client = this.#client;
    const writer = new ApplicationWriter({
      client,
      store: this.#store,
      recordEvent: (application, { type, reason, message }) => {
        let project: AppProject | undefined;
        try {
          project = projectSource.getProject(application);
        } catch {
          // An event without the labels of the project is better than none.
        }
        const { name } = application.metadata;
        this.#events.push({ type, reason, message, name, labels: eventLabels(application, project, labels) });
      },
    });
    const comparer = new StateComparer({
      ...common,
      statusRefreshMs: entry.refresh * 1000,
      repoErrorGraceMs: 0,
    });
    const syncer = new ApplicationSyncer({
      ...common,
      comparer,
      waveDelayMs: 0,
      saveHistory: async (application, history) => {
        await writer.patch(application, 'merge', { status: { history } });
      },
    });
    const scheduler = this.#scheduler;
    const { backoff, selfHeal } = entry;
    const refresher = new ApplicationRefresher({
      ...common,
      client,
      writer,
      comparer,
      store: this.#store,
      projects: projectSource,
      selfHeal: backoff
        ? ({
            initialMs: backoff.initial * 1000,
            factor: backoff.factor,
            maxMs: backoff.cap * 1000,
          } satisfies SelfHealBackoff)
        : selfHeal * 1000,
      persistResourceHealth: entry.inlineHealth,
      requestRefresh: (application, level, afterMs) =>
        scheduler.requestRefresh(storeKey(application), level, afterMs),
      isApplication: (instance) => this.#store.get(this.#triggers.keyOf(instance)) !== undefined,
    });
    this.#triggers = new ControllerTriggers({
      applications: this.#store,
      projectSource,
      database,
      sharding: new ClusterSharding({ shard: 0, replicas: 1, algorithm: 'legacy' }),
      scheduler,
      cache,
      namespace: NAMESPACE,
      applicationNamespaces: entry.namespaces,
    });
    this.#reconciler = new ApplicationReconciler({
      client,
      applications: this.#store,
      projects: this.#projects,
      projectSource,
      writer,
      refresher,
      runner: new OperationRunner({
        syncer,
        projects: projectSource,
        writer,
        syncTimeoutMs: entry.syncTimeout * 1000,
        onCompleted: (application, state) => this.#reconciler.onOperationCompleted(application, state),
      }),
      deleter: new ApplicationDeleter({ ...common, client, manifests: new ManifestLoader(common) }),
      scheduler,
      timeouts: { refreshMs: entry.refresh * 1000, hardRefreshMs: entry.hardRefresh * 1000 },
      namespace: NAMESPACE,
      isNamespaceAllowed: this.#triggers.isNamespaceAllowed,
    });
    this.#store.onChange((change) => this.#triggers.onApplicationChange(change));
    for (const application of [entry.app, ...entry.others])
      client.applications.set(storeKey(application), application);
    for (const project of [entry.project, ...entry.projects]) {
      client.projects.set(project.metadata.name ?? '', project);
      this.#projects.apply({ type: 'ADDED', object: project });
    }
    this.#watch();
    scheduler.calls = [];
  }

  /** The store learns what the API server has. */
  #watch(): void {
    const { applications } = this.#client;
    for (const key of [...applications.keys()].sort()) {
      const object = cloneJson(applications.get(key)!);
      // The API server reports all applications again from time to time.
      this.#store.apply({ type: this.#store.get(key) ? 'MODIFIED' : 'ADDED', object });
    }
    for (const application of [...this.#store.values()])
      if (!applications.has(storeKey(application)))
        this.#store.apply({ type: 'DELETED', object: application });
  }

  async run(): Promise<Outcome[]> {
    const outcomes: Outcome[] = [];
    const start = Date.now();
    let shift = 0;
    for (const [index, step] of this.#entry.steps.entries()) {
      // Each step seems to take 14 seconds, however fast this computer is. That is never close to the end of a delay.
      const nextShift = 14 * (index + 1) - Math.round((Date.now() - start) / 1000);
      this.#age(nextShift - shift);
      shift = nextShift;
      this.#scheduler.calls = [];
      this.#cluster.log = [];
      this.#events = [];
      this.#users = [];
      if (step.repos) this.#entry.repos = step.repos;
      await this.#do(step);
      if (step.do !== 'fail') this.#client.failing.codes = [];
      outcomes.push(await this.#outcome());
    }
    return outcomes;
  }

  /** Time passes for everything that has been stored. */
  #age(seconds: number): void {
    const older = <T>(value: T): T => mapText(value, (text) => shifted(text, seconds));
    const { applications } = this.#client;
    for (const [key, value] of applications) applications.set(key, older(value));
    for (const value of [...this.#store.values()]) this.#store.writeBack(older(value));
  }

  async #do(step: LoopStep): Promise<void> {
    const client = this.#client;
    const { level, key = storeKey(this.#entry.app) } = step;
    const application = client.applications.get(key);
    const name = key.split('/')[1] ?? '';
    switch (step.do) {
      case 'refresh':
        if (level !== undefined) this.#scheduler.requestRefresh(key, level as RefreshLevel);
        return this.#reconciler.refresh(key);
      case 'operate':
        return this.#reconciler.operate(key);
      case 'project':
        return this.#reconciler.finalizeProject(key);
      case 'advance':
        return this.#cluster.advance();
      case 'lose':
        return this.#cluster.lose(step.seconds ?? 0);
      case 'age':
        return this.#age(step.seconds ?? 0);
      case 'terminate':
        if (!isOperationInProgress(application)) return;
        client.write(key, 'merge', step.patch);
        if (!step.quiet) this.#watch();
        return;
      case 'patch':
        if (application) client.write(key, 'merge', step.patch);
        if (application && !step.quiet) this.#watch();
        return;
      case 'delete':
        if (!application || application.metadata.deletionTimestamp) return;
        if (application.metadata.finalizers?.length)
          client.write(key, 'merge', { metadata: { deletionTimestamp: timeIn(0) } });
        else client.applications.delete(key);
        if (!step.quiet) this.#watch();
        return;
      case 'watch':
        return this.#watch();
      case 'deleteProject':
        if (client.projects.has(name))
          await client.patchProject(name, { metadata: { deletionTimestamp: timeIn(0) } });
        return this.#reportProject(name);
      case 'patchProject':
        if (client.projects.has(name)) await client.patchProject(name, step.patch);
        return this.#reportProject(name);
      case 'live':
        this.#entry.liveError = step.error ?? '';
        return;
      case 'fail':
        client.failing = { verb: step.verb ?? '', codes: [...(step.codes ?? [])] };
        return;
      case 'object':
        return this.#triggers.onObjectChange(new Map(Object.entries(step.managed ?? {})), step.ref!);
      default:
        assert.equal(step.do, 'repos');
    }
  }

  #reportProject(name: string): void {
    const project = this.#client.projects.get(name);
    if (project) this.#projects.apply({ type: 'MODIFIED', object: project });
  }

  async #outcome(): Promise<Outcome> {
    const instance = instanceName(this.#entry.app, NAMESPACE);
    const outcome = {
      apps: Object.fromEntries(this.#client.applications),
      store: Object.fromEntries([...this.#store.values()].map((object) => [storeKey(object), object])),
      projects: [...this.#client.projects.values()].map(({ metadata }) => ({
        name: metadata.name,
        finalizers: metadata.finalizers,
      })),
      tree: await this.#cache.getResourcesTree(instance),
      managed: await this.#cache.getManagedResources(instance),
      events: this.#events,
      log: [...this.#cluster.log],
      users: this.#users,
      live: [...this.#cluster.live.keys()],
      calls: this.#scheduler.calls,
      requested: Object.fromEntries(this.#scheduler.requested),
    };
    return mapText(outcome, relative) as unknown as Outcome;
  }
}

const isOperationInProgress = (application: Application | undefined): boolean => {
  const { phase } = application?.status?.operationState ?? {};
  return phase !== undefined && !isCompleted(phase);
};

const split = (text: string): string[] => text.split(',').filter(Boolean);

// ---------------------------------------------------------------------------------------------------------------------
// Comparison

/** Leaves out empty values, which the two languages write differently. */
function dense(value: unknown, key = ''): unknown {
  if (key === 'finalizers' && Array.isArray(value)) return [...value].sort();
  if (key === 'syncResult' && isObject(value))
    return {
      ...(dense({ ...value, resources: undefined }) as JsonObject),
      resources: sortedBy(value.resources as JsonObject[], nodeKey).map((item) => dense(item)),
    };
  if (Array.isArray(value)) return value.map((item) => dense(item));
  if (key === 'message') return readable(String(value));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .map(([name, item]) => [name, dense(item, name)])
      .filter(([, item]) => item && !(typeof item === 'object' && Object.keys(item as object).length === 0)),
  );
}

/** Texts that are nicer than those of the original. */
const readable = (text: string): string =>
  text
    // Failures are listed in random order there.
    .replace(/(?<=(?:failed to apply|unsuccessfully), reason: ).*?(?=\. Retrying|$)/, (reasons) =>
      reasons.split(',').sort().join(),
    )
    // So are hooks, and sometimes more than once.
    .replace(/(?<=hook\(s\) failed: ).*$/, (names) => sorted(names.split(', ')).join(', '))
    .replace('error getting permitted app live objects:', 'error executing pre-delete hooks:')
    .replace(/(?<=migration for )\{(\S*) (\S+) (\S*) (\S+)\}/g, '$1/$2/$3/$4')
    .replace(/(failed to (?:get|update) resource: )\1/g, '$1')
    .replace('failed to derive service', 'error deriving service')
    .replace(/hook \{(\S*) (\S+) (\S*) (\S*)\}(: unknown)?/g, 'hook $1/$2/$3/$4');

const nodeKey = ({ group, kind, namespace, name, syncPhase }: JsonObject): unknown => [
  group,
  kind,
  namespace,
  name,
  syncPhase,
];
const sorted = (texts: readonly string[] | null | undefined): string[] => [...new Set(texts ?? [])].sort();
const sortedBy = <T>(items: readonly T[] | null | undefined, key: (item: T) => unknown): T[] =>
  [...(items ?? [])].sort((a, b) => (stringifyJson(key(a)) < stringifyJson(key(b)) ? -1 : 1));

const mapValues = <T>(record: Record<string, T>, change: (value: T, key: string) => T): Record<string, T> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, change(value, key)]));

/** The next refresh of the original drops this condition, since its store does not learn about it. */
function withoutDeletionError(application: Application): Application {
  const { status } = application;
  const conditions = status?.conditions?.filter(({ type }) => type !== 'DeletionError') ?? [];
  return { ...application, status: { ...status, conditions } };
}

/** Our store learns about some changes of the controller itself at once, unlike the original's. */
const withoutOwnChanges = (application: Application): Application => ({
  ...withoutDeletionError(application),
  metadata: { ...application.metadata, finalizers: [] },
});

/** Sorts what has no order in the original, and leaves out what we do differently on purpose. */
function comparable(outcome: Outcome): unknown {
  const { tree, managed } = outcome;
  return dense({
    ...outcome,
    apps: mapValues(outcome.apps, withoutDeletionError),
    store: Object.fromEntries(
      // The original keeps an application that is gone until the watch says so.
      Object.entries(mapValues(outcome.store, withoutOwnChanges)).filter(([key]) => key in outcome.apps),
    ),
    projects: sortedBy(outcome.projects, ({ name }) => name),
    tree: tree && {
      ...tree,
      nodes: sortedBy(tree.nodes, (node) => nodeKey(node as never)),
      orphanedNodes: sortedBy(tree.orphanedNodes, (node) => nodeKey(node as never)),
      // The original splits large trees for its cache.
      shardsCount: undefined,
    },
    managed: sortedBy(managed, (resource) => nodeKey(resource as never)).map((resource) => ({
      ...resource,
      ...Object.fromEntries(
        (['targetState', 'liveState', 'normalizedLiveState', 'predictedLiveState'] as const).map((field) => [
          field,
          // The fields of these objects have another order.
          parseJson(resource[field] || 'null'),
        ]),
      ),
    })),
    log: sorted(outcome.log),
    // The original always says who would write.
    users: outcome.log?.length ? sorted(outcome.users) : [],
    live: sorted(outcome.live),
    // A queue entry for a deleted application would do nothing.
    calls: sorted(outcome.calls)
      .filter((call) => !/^refresh .* now$/.test(call))
      .map((call) => call.replace(/ now$/, ' soon').replace(/@-\d+$/, '@0')),
  });
}

/** The settings as the data of `argocd-cm`. */
const configOfCase = ({ settings, eventLabels: { include, exclude } }: Case): Record<string, string> => ({
  ...configOf(settings),
  'resource.includeEventLabelKeys': include,
  'resource.excludeEventLabelKeys': exclude,
});

describe('controller loop', () => {
  it('does the same as the original after every step', async () => {
    const cases = Array.from({ length: CASES }, randomCase);
    const answers = originalAnswers(
      'controller/loop',
      cases.map((entry) => {
        const { settings: _, eventLabels: _labels, ...world } = entry;
        return { op: 'loop', p: { ...world, config: configOfCase(entry) } };
      }),
      '/opt/oracle/bin/oracle-controller',
    );
    const only = process.env.CASE ? Number(process.env.CASE) : undefined;
    const failures: string[] = [];
    const seen = new Map<string, number>();
    const queue = [...cases.entries()].filter(([index]) =>
      only === undefined ? index < RUN_CASES : index === only,
    );
    const work = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [index, entry] = next;
        const { result, error } = answers[index]!;
        assert.ok(!error, `case ${index}: ${error}`);
        const expected = mapText(result as Outcome[], withoutUnixTimes).map(comparable);
        const outcomes = mapText(await new Loop(entry).run(), withoutUnixTimes).map(comparable);
        const actual = withTimesOf(expected, outcomes) as unknown[];
        for (const outcome of result as Outcome[])
          for (const event of outcome.events ?? []) {
            const text = `${event.reason}: ${String(event.message).slice(0, 40)}`;
            seen.set(text, (seen.get(text) ?? 0) + 1);
          }
        if (process.env.CASE)
          writeFileSync(process.env.DUMP ?? '/dev/null', stringifyJson({ entry, expected, actual }));
        if (equalJson(actual, expected)) continue;
        const step = expected.findIndex((value, at) => !equalJson(value, actual[at]));
        const done = entry.steps.slice(only === undefined ? step : 0, step + 1).map(stringifyJson);
        failures.push(
          `case ${index}, step ${step} ${done.join('\n').slice(0, only === undefined ? 200 : 5000)}:\n  ${differences(actual[step], expected[step]).slice(0, 12).join('\n  ')}`,
        );
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    if (process.env.SEED)
      console.log(Object.fromEntries([...seen].sort(([, a], [, b]) => b - a).slice(0, 30)));
    assert.ok(failures.length === 0, `${failures.length} differ:\n${failures.slice(0, 10).join('\n')}`);
  });
});
