import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application, ApplicationCondition, ApplicationSource } from '../../src/api/types.ts';
import * as app from '../../src/application/index.ts';
import { haveRelevantChanges, refreshPathsOf } from '../../src/application/paths.ts';
import { equalJson, isObject, type JsonObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';

const random = new Random(SEED);

const some = (object: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const maybe = <T>(probability: number, value: () => T): T | undefined =>
  random.chance(probability) ? value() : undefined;
const listOf = <T>(most: number, item: () => T): T[] => Array.from({ length: random.int(most + 1) }, item);

const PATHS = ['', '.', 'guestbook', './guestbook/', '/', 'a/b', '../x', 'a/../b', 'web/*', 'web/[a', 'a//b'];
const source = (): ApplicationSource =>
  some({
    repoURL: random.pick(['https://example.com/a.git', 'oci://example.com/a', '']),
    path: maybe(0.8, () => random.pick(PATHS)),
    targetRevision: maybe(0.7, () => random.pick(['HEAD', 'v1', ''])),
    chart: maybe(0.1, () => 'web'),
    ref: maybe(0.1, () => random.pick(['values', ''])),
    helm: maybe(0.2, () =>
      some({
        parameters: maybe(0.7, () => listOf(2, () => ({ name: random.pick(['a', 'b']), value: '1' }))),
        valuesObject: maybe(0.3, () => ({ a: random.int(2) })),
        skipCrds: maybe(0.3, () => random.chance(0.5)),
      }),
    ),
    kustomize: maybe(0.1, () => ({ commonLabels: random.pick([{}, { a: '1' }]) })),
    directory: maybe(0.1, () => ({ recurse: random.chance(0.5) })),
    plugin: maybe(0.1, () => ({
      env: random.pick([[], [{ name: 'A', value: '1' }]]),
      parameters: listOf(2, () => ({ name: random.pick(['a', 'b']), string: 'x' })),
    })),
  }) as unknown as ApplicationSource;

const METADATA = [
  {},
  { labels: {} },
  { labels: { a: '1' } },
  { labels: { a: '2' }, annotations: { b: '1' } },
];
const TIMES = [
  '2024-01-01T00:00:00Z',
  '2023-06-01T02:00:00+02:00',
  '2024-01-01T00:00:01Z',
  'x',
  '2024-01-01',
  '',
];
const TYPES = ['ComparisonError', 'SyncError', 'SharedResourceWarning', 'OrphanedResourceWarning'] as const;
const condition = (): ApplicationCondition => ({
  type: random.pick(TYPES),
  message: random.pick(['one', 'two', 'zürich']),
});
const FINALIZERS = [
  app.RESOURCES_FINALIZER,
  `${app.RESOURCES_FINALIZER}/background`,
  `${app.RESOURCES_FINALIZER}/foreground`,
  `${app.RESOURCES_FINALIZER}/other`,
  app.PRE_DELETE_FINALIZER,
  `${app.POST_DELETE_FINALIZER}/cleanup`,
  app.POST_DELETE_FINALIZER,
];

function application(): Application {
  const annotations: JsonObject = some({
    'argocd.argoproj.io/refresh': maybe(0.3, () => random.pick(['normal', 'hard', 'x', ''])),
    'argocd.argoproj.io/hydrate': maybe(0.3, () => random.pick(['normal', 'hard', ''])),
    'argocd.argoproj.io/deletion-approved': maybe(0.5, () => random.pick(TIMES)),
    'argocd.argoproj.io/manifest-generate-paths': maybe(0.7, () =>
      listOf(3, () => random.pick([...PATHS, '/web', ' /a/b ', '/web/*.yaml'])).join(';'),
    ),
  });
  const metadata = maybe(0.6, () => random.pick(METADATA));
  return {
    metadata: some({
      name: 'web',
      namespace: maybe(0.9, () => random.pick(['argocd', 'team', ''])),
      annotations: maybe(0.95, () => annotations),
      finalizers: maybe(0.7, () => listOf(3, () => random.pick(FINALIZERS))),
    }),
    spec: some({
      project: maybe(0.8, () => random.pick(['default', '', 'team'])),
      destination: some({
        server: maybe(0.8, () => 'https://example.com'),
        namespace: maybe(0.8, () => 'web'),
      }),
      source: maybe(0.7, source),
      sources: maybe(0.4, () => listOf(2, source)),
      sourceHydrator: maybe(0.15, () =>
        some({
          drySource: { repoURL: 'https://example.com/a.git', targetRevision: 'main', path: 'dry' },
          syncSource: some({
            targetBranch: 'env',
            path: random.pick(PATHS),
            repoURL: maybe(0.3, () => 'https://example.com/b.git'),
          }),
          hydrateTo: maybe(0.5, () => ({ targetBranch: 'next' })),
        }),
      ),
      ignoreDifferences: maybe(0.3, () => listOf(1, () => ({ kind: 'Service', jsonPointers: ['/spec'] }))),
      syncPolicy: maybe(0.7, () => some({ managedNamespaceMetadata: metadata })),
    }),
    status: some({
      sync: some({
        status: 'Synced',
        revision: maybe(0.7, () => random.pick(['a', ''])),
        revisions: maybe(0.4, () => listOf(2, () => 'b')),
      }),
      reconciledAt: maybe(0.8, () => random.pick(['2020-01-01T00:00:00Z', '2999-01-01T00:00:00Z'])),
      conditions: maybe(0.8, () =>
        listOf(4, () =>
          some({ ...condition(), lastTransitionTime: maybe(0.8, () => '2024-01-01T00:00:00Z') }),
        ),
      ),
      operationState: maybe(0.7, () =>
        some({
          operation: {},
          phase: 'Succeeded',
          startedAt: '2024-01-01T00:00:00Z',
          syncResult: maybe(0.8, () =>
            some({
              revision: '',
              managedNamespaceMetadata: random.chance(0.6) ? metadata : random.pick(METADATA),
            }),
          ),
        }),
      ),
    }),
  } as unknown as Application;
}

const cases = Array.from({ length: 1500 }, () => ({
  app: application(),
  other: source(),
  since: '2024-01-01T00:00:00Z',
  files: listOf(3, () =>
    random.pick([
      'guestbook/a.yaml',
      'web/a.yaml',
      '/web/x/a.yaml',
      'a/b',
      'a/b/c.yaml',
      'x/a.yaml',
      'README.md',
    ]),
  ),
  found: listOf(3, condition),
  evaluated: TYPES.filter(() => random.chance(0.6)),
}));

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

function facts({
  app: application,
  other,
  since,
  files,
  found,
  evaluated,
}: (typeof cases)[number]): JsonObject {
  const { spec, status } = application;
  const first = app.sourceOf(spec);
  const paths = refreshPathsOf(application, first);
  return {
    instance: app.instanceName(application, 'argocd'),
    qualified: app.qualifiedName(application),
    project: app.projectOf(application),
    multi: app.hasMultipleSources(spec),
    source: first,
    sources: app.sourcesOf(spec),
    same: app.sameSource(first, other),
    ref: app.isRefSource(first),
    chart: app.isChartSource(first),
    oci: app.isOciSource(first),
    revisions: app.syncedRevisions(status),
    // The original cannot do this without a source.
    comparedTo: app.sourcesOf(spec).length > 0 ? app.comparedTo(spec, app.sourcesOf(spec)) : undefined,
    expired: app.isExpired(status, 3_600_000),
    refresh: app.requestedRefresh(application),
    hydrate: app.requestedHydration(application),
    confirmed: app.isDeletionConfirmed(application, since),
    namespaceChanged: app.hasChangedNamespaceMetadata(application),
    cascade: app.cascadingFinalizer(application) !== undefined,
    policy: app.cascadingFinalizer(application),
    preDelete: app.hasFinalizer(application, app.PRE_DELETE_FINALIZER),
    postDelete: app.hasFinalizer(application, app.POST_DELETE_FINALIZER),
    paths,
    relevant: haveRelevantChanges(paths, files),
    conditions: app
      .mergeConditions(status?.conditions ?? [], found, evaluated, 'now')
      .map(({ type, message, lastTransitionTime }) =>
        lastTransitionTime ? [type, message, lastTransitionTime] : [type, message],
      ),
  };
}

describe('application helpers', () => {
  it('agree with the methods of the original', () => {
    const answers = originalAnswers(
      'application/application',
      cases.map((p) => ({ op: 'application', p })),
      '/opt/oracle/bin/oracle-comparison',
    );
    const failures: string[] = [];
    for (const [index, entry] of cases.entries()) {
      const { result, error } = answers[index]!;
      assert.ok(!error, `case ${index}: ${error}`);
      const actual = dense(parseJson(stringifyJson(facts(entry))));
      const expected = dense(result);
      if (!equalJson(actual, expected))
        failures.push(`case ${index}: ${differences(actual, expected).join('\n  ')}`);
    }
    assert.ok(failures.length === 0, `${failures.length} differ:\n${failures.slice(0, 10).join('\n')}`);
  });
});
