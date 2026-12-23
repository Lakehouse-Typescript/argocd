import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application, ApplicationSource, AppProject, ResourceDiff } from '../../src/api/types.ts';
import { type Comparison, StateComparer } from '../../src/controller/compare.ts';
import { errorMessage } from '../../src/errors.ts';
import {
  cloneJson,
  equalJson,
  isObject,
  type JsonObject,
  parseJson,
  stringifyJson,
} from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { configOf, type FakeRepo, fakePorts, type World } from '../support/fake-world.ts';

const random = new Random(SEED);
const REPO = 'https://example.com/guestbook.git';
const OTHER_REPO = 'https://example.com/values.git';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

type Step = {
  revisions: string[];
  noCache: boolean;
  noRevisionCache: boolean;
  local: string[];
  multi: boolean;
  repos?: Record<string, FakeRepo>;
  status?: JsonObject;
  store: boolean;
};
type Case = World & { steps: Step[]; refreshSeconds: number; graceSeconds: number };

const maybe = <T>(probability: number, value: () => T): T | undefined =>
  random.chance(probability) ? value() : undefined;
/** The fields that have a value. */
const some = (object: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

const KINDS: [apiVersion: string, kind: string, body: () => JsonObject][] = [
  ['v1', 'ConfigMap', () => ({ data: { a: random.pick(['1', '2']) } })],
  ['v1', 'Service', () => ({ spec: { ports: [{ port: random.pick([80, 81]) }] } })],
  ['apps/v1', 'Deployment', () => ({ spec: { replicas: random.int(3), selector: {} } })],
  [
    'rbac.authorization.k8s.io/v1',
    'ClusterRole',
    () => ({ rules: [{ verbs: [random.pick(['get', 'list'])] }] }),
  ],
  ['v1', 'Namespace', () => ({})],
  ['example.com/v1', 'Widget', () => ({ spec: { size: random.int(3) } })],
  ['batch/v1', 'Job', () => ({ spec: { template: {} } })],
  ['argoproj.io/v1alpha1', 'Application', () => ({ spec: { project: 'default' } })],
  ['v1', 'Secret', () => ({ data: { a: 'YQ==' } })],
];

const ANNOTATIONS: [name: string, values: string[]][] = [
  [
    'argocd.argoproj.io/hook',
    ['PreSync', 'Sync', 'PostSync', 'Skip', 'PreDelete', 'PostDelete', 'SyncFail', 'PreSync,PostDelete'],
  ],
  ['argocd.argoproj.io/sync-options', ['Prune=confirm', 'Delete=confirm', 'Prune=false', 'Replace=true']],
  ['argocd.argoproj.io/compare-options', ['IgnoreExtraneous', 'ServerSideDiff=false']],
  ['argocd.argoproj.io/sync-wave', ['-1', '3', 'x']],
  ['argocd.argoproj.io/ignore-healthcheck', ['true', 'false']],
  [
    'helm.sh/hook',
    ['pre-install', 'post-install', 'crd-install', 'test', 'post-delete', 'pre-upgrade,post-upgrade'],
  ],
  ['helm.sh/hook-weight', ['5']],
];

function manifest(): JsonObject {
  const [apiVersion, kind, body] = random.pick(KINDS);
  const isNamespaced = !['ClusterRole', 'Namespace'].includes(kind);
  const annotations = Object.fromEntries(
    ANNOTATIONS.filter(() => random.chance(0.06)).map(([name, values]) => [name, random.pick(values)]),
  );
  const name = kind === 'Namespace' ? random.pick(['guestbook', 'other']) : random.pick(['web', 'api', 'db']);
  return {
    apiVersion,
    kind,
    metadata: some({
      ...(random.chance(0.04) ? { generateName: `${name}-` } : { name }),
      namespace: maybe(isNamespaced ? 0.2 : 0.05, () => random.pick(['guestbook', 'other'])),
      annotations: Object.keys(annotations).length > 0 ? annotations : undefined,
      labels: maybe(0.1, () => ({ team: random.pick(['a', 'b']) })),
    }),
    ...body(),
  };
}

const metadataOf = (object: JsonObject): JsonObject => object.metadata as JsonObject;

/** What a cluster makes of a manifest, with changes of others. */
function liveObject(source: JsonObject, settings: World['settings']): KubernetesObject {
  const object = cloneJson(source);
  const metadata = metadataOf(object);
  const kind = String(object.kind);
  if (!['ClusterRole', 'Namespace'].includes(kind)) metadata.namespace ??= 'guestbook';
  else delete metadata.namespace;
  metadata.name ??= `${metadata.generateName}x1`;
  metadata.uid = `${kind}/${metadata.namespace ?? ''}/${metadata.name}`;
  metadata.resourceVersion = '7';
  const group = String(object.apiVersion).includes('/') ? String(object.apiVersion).split('/')[0] : '';
  const owner = random.pick(['web', 'web', 'web', 'web', 'other', 'team_web', '']);
  if (owner) {
    const place = random.chance(0.9)
      ? `${metadata.namespace ?? 'guestbook'}/${metadata.name}`
      : 'guestbook/copy';
    metadata.annotations = {
      ...(metadata.annotations as JsonObject),
      'argocd.argoproj.io/tracking-id': `${owner}:${group}/${kind}:${place}`,
      ...(settings.installationId && random.chance(0.7)
        ? { 'argocd.argoproj.io/installation-id': settings.installationId }
        : {}),
    };
    metadata.labels = { ...(metadata.labels as JsonObject), [settings.labelKey]: owner };
  }
  if (random.chance(0.3)) {
    const [, , body] = KINDS.find((entry) => entry[1] === kind)!;
    Object.assign(object, body());
  }
  if (kind === 'Deployment' && random.chance(0.6))
    object.status = random.pick([
      { replicas: 1, updatedReplicas: 1, availableReplicas: 1 },
      { conditions: [{ type: 'Progressing', reason: 'ProgressDeadlineExceeded' }] },
    ]);
  if (kind === 'Job')
    object.status = random.pick([{}, { conditions: [{ type: 'Failed', status: 'True', message: 'no' }] }]);
  if (kind === 'Application')
    object.status = random.pick([{}, { health: { status: 'Degraded', message: 'bad' } }]);
  if (random.chance(0.05)) metadata.deletionTimestamp = '2024-01-01T00:00:00Z';
  if (random.chance(0.03)) metadata.ownerReferences = [{ kind: 'X', name: 'x', uid: 'x', apiVersion: 'v1' }];
  return object as unknown as KubernetesObject;
}

function sourceAt(url: string): ApplicationSource {
  return some({
    repoURL: url,
    path: maybe(0.8, () => 'guestbook'),
    targetRevision: random.pick(['HEAD', 'main', SHA]),
    chart: maybe(0.05, () => 'web'),
    ref: maybe(url === OTHER_REPO ? 0.6 : 0.02, () => 'values'),
    name: maybe(0.2, () => 'first'),
  }) as unknown as ApplicationSource;
}

function application(sources: ApplicationSource[]): Application {
  const isMulti = sources.length > 1 || random.chance(0.2);
  const namespace = random.pick(['argocd', 'argocd', 'argocd', 'team', 'guestbook']);
  const options = ['CreateNamespace=true', 'Prune=confirm', 'Delete=confirm', 'ApplyOutOfSyncOnly=true'];
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: some({
      name: 'web',
      namespace,
      uid: `Application/${namespace}/web`,
      annotations: some({
        'argocd.argoproj.io/refresh': maybe(0.1, () => random.pick(['normal', 'hard'])),
        'argocd.argoproj.io/manifest-generate-paths': maybe(0.4, () =>
          random.pick(['.', '/shared;../common', '']),
        ),
        'argocd.argoproj.io/compare-options': maybe(0.1, () => 'ServerSideDiff=false'),
      }),
    }),
    spec: some({
      project: 'default',
      destination: {
        server: 'https://kubernetes.default.svc',
        namespace: random.chance(0.97) ? 'guestbook' : '',
      },
      ...(isMulti ? { sources } : { source: sources[0] }),
      ignoreDifferences: maybe(0.15, () => [{ kind: 'ConfigMap', jsonPointers: ['/data/a'] }]),
      syncPolicy: maybe(0.6, () =>
        some({
          syncOptions: options.filter(() => random.chance(0.4)),
          managedNamespaceMetadata: maybe(0.5, () =>
            some({
              labels: maybe(0.7, () => ({ team: 'a' })),
              annotations: maybe(0.4, () => ({ owner: 'a' })),
            }),
          ),
        }),
      ),
    }),
  } as unknown as Application;
}

const project = (): AppProject =>
  ({
    metadata: { name: 'default', namespace: 'argocd' },
    spec: some({
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: random.pick(['*', '*', '*', 'guestbook', '!other']) }],
      clusterResourceWhitelist: maybe(0.85, () => [
        random.pick([
          { group: '*', kind: '*' },
          { group: '', kind: 'Namespace', name: 'guest*' },
        ]),
      ]),
      namespaceResourceBlacklist: maybe(0.1, () => [{ group: '', kind: 'Service' }]),
      sourceNamespaces: ['*'],
      sourceIntegrity: maybe(0.1, () => ({
        git: { policies: [{ repos: [{ url: '*' }], gpg: { mode: 'head', keys: ['4AEE18F83AFDEB23'] } }] },
      })),
    }),
  }) as unknown as AppProject;

const repo = (manifests: JsonObject[]): FakeRepo =>
  some({
    manifests: manifests.map(stringifyJson),
    revision: random.pick([SHA, SHA, OTHER_SHA]),
    sourceType: random.pick(['Directory', 'Helm']),
    error: maybe(0.05, () => 'rpc error: code = Unknown desc = app path does not exist'),
    problems: maybe(0.1, () => random.pick([[], ['bad signature'], ['one', 'two']])),
    changes: random.chance(0.4),
    resolved: random.pick(['', SHA, OTHER_SHA]),
  }) as FakeRepo;

function randomCase(): Case {
  const labelKey = random.pick(['app.kubernetes.io/instance', 'example.com/app']);
  const settings: World['settings'] = {
    labelKey,
    trackingMethod: random.pick(['annotation', 'annotation', 'label', 'annotation+label', '']),
    installationId: random.chance(0.2) ? 'main' : '',
    excluded: random.chance(0.15) ? ['batch/Job'] : [],
    selectors: random.chance(0.15) ? { '/ConfigMap': random.pick(['team', 'team=a', '!team']) } : {},
    overrides: {},
    aggregatedRoles: random.chance(0.2),
  };
  const wanted = Array.from({ length: random.int(6) }, manifest);
  if (random.chance(0.03)) wanted.push({ apiVersion: 'v1', metadata: { name: 'no-kind' } });
  if (random.chance(0.1) && wanted.length > 0) wanted.push(cloneJson(random.pick(wanted)));
  const live = [
    ...wanted.filter((object) => object.kind && random.chance(0.7)),
    ...Array.from({ length: random.int(3) }, manifest),
  ].map((object) => liveObject(object, settings));
  const sources = [sourceAt(REPO), ...(random.chance(0.35) ? [sourceAt(OTHER_REPO)] : [])];
  const app = application(sources);
  const isMulti = app.spec.sources !== undefined;
  const repos = {
    [REPO]: repo(wanted),
    [OTHER_REPO]: repo(random.chance(0.5) ? [manifest()] : []),
  };
  const comparedTo = some({
    ...(isMulti ? { sources } : { source: sources[0] }),
    destination: app.spec.destination,
    ignoreDifferences: app.spec.ignoreDifferences,
  });
  const status = (): JsonObject => ({
    sync: {
      status: random.pick(['Synced', 'OutOfSync', 'OutOfSync', 'Unknown']),
      comparedTo: random.chance(0.9) ? comparedTo : { destination: {} },
      ...(isMulti
        ? { revisions: sources.map(() => random.pick([SHA, SHA, OTHER_SHA])) }
        : { revision: random.pick([SHA, SHA, OTHER_SHA]) }),
    },
    reconciledAt: random.pick(['2999-01-01T00:00:00Z', '2999-01-01T00:00:00Z', '2020-01-01T00:00:00Z']),
  });
  const step = (index: number): Step => ({
    revisions: random.pick([[], [], sources.map(() => random.pick(['', 'main', SHA]))]),
    noCache: random.chance(0.1),
    noRevisionCache: random.chance(0.3),
    local: random.chance(0.07) ? [stringifyJson(manifest())] : [],
    multi: isMulti,
    store: true,
    ...(index > 0 ? { status: status() } : {}),
    ...(index > 0 && random.chance(0.3) ? { repos: { ...repos, [REPO]: repo(wanted) } } : {}),
  });
  return {
    app,
    project: project(),
    settings,
    repos,
    live,
    liveError: random.chance(0.03) ? 'connection refused' : '',
    clusterScoped: ['rbac.authorization.k8s.io/ClusterRole', '/Namespace'],
    unknown: random.chance(0.1) ? ['example.com/Widget'] : [],
    steps: Array.from({ length: 3 }, (_, index) => step(index)),
    refreshSeconds: random.pick([0, 3600]),
    graceSeconds: random.pick([0, 0, 3600]),
  };
}

/** Leaves out empty values, which the two languages write differently. */
function dense(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dense);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, item]) => [key, dense(item)])
      .filter(([, item]) => item && !(typeof item === 'object' && Object.keys(item as object).length === 0)),
  );
}

const keyOf = ({ group, kind, namespace, name }: Comparison['managedResources'][number]): string =>
  `${group}/${kind}/${namespace}/${name}`;

function describeComparison(result: Comparison, requests: readonly JsonObject[]): JsonObject {
  return {
    sync: parseJson(stringifyJson(result.syncStatus)),
    health: result.health.status,
    message: result.health.message,
    managed: result.managedResources.map((resource, index) => ({
      key: keyOf(resource),
      version: resource.version,
      hook: resource.isHook,
      modified: resource.diff.modified,
      live: parseJson(resource.diff.normalizedLive),
      predicted: parseJson(resource.diff.predictedLive),
      status: result.resources[index],
      target: resource.target,
    })),
    conditions: result.conditions.map(({ type, message }) => `${type}: ${message}`),
    hooks: result.reconciliation.hooks.map(({ kind, metadata }) => `${kind}/${metadata?.name ?? ''}`),
    preDelete: result.hasPreDeleteHooks,
    postDelete: result.hasPostDeleteHooks,
    changes: result.mayHaveChanges,
    types: result.sourceTypes,
    requests,
  };
}

/** Sorts what has no order in the original. */
function comparable(value: unknown): JsonObject {
  const result = dense(value) as JsonObject;
  const text = (item: unknown): string =>
    typeof item === 'string' ? item : String((item as JsonObject).key);
  for (const field of ['managed', 'conditions', 'hooks']) {
    const list = result[field];
    if (Array.isArray(list))
      result[field] = list.sort((a, b) => (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0));
  }
  // Of many causes the original names any three.
  if (typeof result.message === 'string')
    result.message = result.message.includes(' more')
      ? result.message.replace(/^.* and/, '')
      : result.message.replace('Caused by ', '').split(', ').sort().join(', ');
  return result;
}

const cases = Array.from({ length: 500 }, randomCase);

describe('comparison of an application with its live state', () => {
  it('has the same outcome as in the original', async () => {
    const answers = originalAnswers(
      'controller/compare',
      cases.map(({ settings, ...world }) => ({ op: 'compare', p: { ...world, config: configOf(settings) } })),
      '/opt/oracle/bin/oracle-controller',
    );
    const failures: string[] = [];
    const seen = new Map<string, number>();
    const count = (what: string): void => void seen.set(what, (seen.get(what) ?? 0) + 1);
    for (const [index, entry] of cases.entries()) {
      const world = cloneJson(entry) as unknown as Case;
      const ports = fakePorts(world);
      const comparer = new StateComparer({
        ...ports,
        statusRefreshMs: entry.refreshSeconds * 1000,
        repoErrorGraceMs: entry.graceSeconds * 1000,
      });
      const { result, error } = answers[index]!;
      assert.ok(!error, `case ${index}: ${error}`);
      for (const [number, step] of entry.steps.entries()) {
        const expected = comparable((result as unknown[])[number]);
        world.repos = step.repos ?? world.repos;
        const app = {
          ...cloneJson(entry.app),
          ...(step.status ? { status: step.status } : {}),
        } as Application;
        ports.requests.length = 0;
        const { sources, source } = app.spec;
        let actual: JsonObject;
        try {
          const comparison = await comparer.compare({
            application: app,
            project: world.project,
            sources: sources ?? [source!],
            revisions: step.revisions,
            isMultiSource: step.multi,
            noCache: step.noCache,
            noRevisionCache: step.noRevisionCache,
            localManifests: step.local,
          });
          if (comparison) {
            actual = comparable(describeComparison(comparison, ports.requests));
            const name = app.metadata.namespace === 'argocd' ? 'web' : `${app.metadata.namespace}_web`;
            await ports.cache.setManagedResources(name, comparison.managedResources.map(cachedDiff));
            count(comparison.syncStatus.status);
          } else {
            actual = comparable({ error: 'failed to get repo objects', requests: ports.requests });
            count('postponed');
          }
        } catch (cause) {
          actual = comparable({ error: errorMessage(cause), requests: ports.requests });
          count('error');
        }
        if (!equalJson(actual, expected))
          failures.push(`case ${index}, step ${number}: ${differences(actual, expected).join('\n  ')}`);
      }
    }
    assert.ok(failures.length === 0, `${failures.length} differ:\n${failures.slice(0, 8).join('\n')}`);
    if (process.env.SEED) console.log(Object.fromEntries(seen));
  });
});

/** A result that can be told from a new one. */
const cachedDiff = ({ group, kind, namespace, name, target, live }: Comparison['managedResources'][number]) =>
  ({
    group,
    kind,
    namespace,
    name,
    targetState: target ? stringifyJson(target) : 'null',
    resourceVersion: live?.metadata?.resourceVersion ?? '',
    modified: true,
    normalizedLiveState: '{"cached":1}',
    predictedLiveState: '{"cached":2}',
  }) as ResourceDiff;
