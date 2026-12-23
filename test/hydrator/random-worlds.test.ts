/** Puts our hydrator and the original into the same random worlds, and compares what they do. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OracleCall } from '../../scripts/oracle.ts';
import type {
  Application,
  AppProject,
  HydrateOperation,
  SourceHydrator,
  SourceHydratorStatus,
  SourceIntegrityCheckResult,
} from '../../src/api/types.ts';
import { HYDRATE_ANNOTATION, qualifiedName } from '../../src/application/index.ts';
import { stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { COMMIT_MESSAGE_TEMPLATE, README_TEMPLATE } from '../../src/settings/hydrator-templates.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import {
  comparable,
  type Event,
  hydratorIn,
  keyOf,
  newApplication,
  newProject,
  newWorld,
  type OrError,
  REPO_URL,
  type Rendering,
  type World,
} from './world.ts';

/** Set `CASES` for longer runs. */
const COUNT = Number(process.env.CASES ?? 2000);
const ORACLE = process.env.HYDRATOR_ORACLE ?? '/opt/oracle/bin/oracle-hydrator';

/** Spellings of the same repository, and others. */
const URLS = [
  REPO_URL,
  REPO_URL,
  `${REPO_URL}.git`,
  'https://EXAMPLE.com/repo/',
  'https://jane@example.com/repo',
  'https://example.com/other',
  'git@example.com:org/repo.git',
  'not a url',
];

const rarely = <T>(random: Random, probability: number, value: () => T, usual: T): T =>
  random.chance(probability) ? value() : usual;

const orFailure = <T>(random: Random, value: T, message: string, probability = 0.04): OrError<T> =>
  random.chance(probability) ? { error: message } : value;

function randomHydrator(random: Random, path: string): SourceHydrator {
  const url = (): string => rarely(random, 0.12, () => random.pick(URLS), REPO_URL);
  const branch = (usual: string): string =>
    rarely(random, 0.06, () => random.pick(['other', 'hydrated', '']), usual);
  return {
    drySource: {
      repoURL: url(),
      targetRevision: branch('main'),
      path: 'base/app',
      ...(random.chance(0.2) ? { helm: { valueFiles: ['a.yaml'], releaseName: '' } } : {}),
    },
    syncSource: {
      targetBranch: rarely(random, 0.1, () => 'hydrated-2', 'hydrated'),
      path: rarely(
        random,
        0.06,
        () => random.pick(['', '.', './', '/', 'a/..', 'app-0', './app-0', '//', '..']),
        path,
      ),
      ...(random.chance(0.15) ? { repoURL: rarely(random, 0.2, () => '', url()) } : {}),
    },
    ...(random.chance(0.85) ? { hydrateTo: { targetBranch: branch('hydrated-next') } } : {}),
  };
}

function randomStatus(random: Random, hydrator: SourceHydrator): SourceHydratorStatus {
  const phase = random.pick(['Hydrating', 'Failed', 'Failed', 'Hydrated', 'Hydrated'] as const);
  const sourceHydrator = random.chance(0.15) ? randomHydrator(random, 'app-0') : hydrator;
  const operation: HydrateOperation = {
    phase,
    message: '',
    startedAt: random.pick(['@4', '@6', '@30']),
    sourceHydrator,
    ...(phase === 'Hydrating' || random.chance(0.05) ? {} : { finishedAt: random.pick(['@1', '@3', '@30']) }),
    ...(random.chance(0.5) ? { drySHA: 'old-sha', hydratedSHA: 'old-hydrated' } : {}),
  };
  return {
    ...(random.chance(0.8) ? { currentOperation: operation } : {}),
    ...(random.chance(0.8) ? { lastComparedDryRevision: random.pick(['old-sha', 'new-sha']) } : {}),
    ...(random.chance(0.3)
      ? {
          lastSuccessfulOperation: {
            drySHA: random.pick(['old-sha', 'abc123']),
            hydratedSHA: 'old-hydrated',
            sourceHydrator,
          },
        }
      : {}),
  };
}

function randomApplication(random: Random, index: number): Application {
  const name = `app-${index}`;
  const { metadata, spec } = newApplication(name);
  const sourceHydrator = randomHydrator(random, name);
  const annotations = random.chance(0.3)
    ? { [HYDRATE_ANNOTATION]: random.pick(['normal', 'hard', '', 'other']) }
    : undefined;
  return {
    metadata: {
      ...metadata,
      namespace: random.pick(['default', 'argocd']),
      ...(annotations ? { annotations } : {}),
    },
    spec: {
      ...spec,
      project: rarely(random, 0.12, () => random.pick(['other', 'missing', 'signed']), 'test-project'),
      sourceHydrator,
    },
    status: { sourceHydrator: randomStatus(random, sourceHydrator) },
  };
}

function randomObjects(random: Random): KubernetesObject[] {
  const candidates = [
    {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: 'a',
        labels: { 'app.kubernetes.io/instance': 'app-0', tier: 'web' },
        annotations: { 'argocd.argoproj.io/tracking-id': 'app-0:/ConfigMap:default/a' },
      },
      data: { text: '<b>&\u2028ü', z: '', a: '1' },
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'b' },
      spec: { ports: [{ port: 80, weight: 1.5 }] },
    },
    {
      apiVersion: 'example.com/v1',
      kind: 'Big',
      metadata: { name: 'c', annotations: { 'argocd.argoproj.io/installation-id': 'x' } },
      spec: { int: 9007199254740993n, float: 1e21, small: 1e-7, none: null, list: [], map: {} },
    },
  ] as unknown[] as KubernetesObject[];
  return candidates.filter(() => random.chance(0.4));
}

const randomIntegrity = (random: Random): SourceIntegrityCheckResult | undefined =>
  random.pick([
    undefined,
    { Checks: [{ Name: 'GIT/GPG', Problems: null }] },
    { Checks: [{ Name: 'GIT/GPG', Problems: ['a', 'b'] }] },
  ]);

function randomRendering(random: Random): Rendering {
  const sourceIntegrityResult = randomIntegrity(random);
  return {
    objects: randomObjects(random),
    revision: 'abc123',
    ...(random.chance(0.7) ? { commands: ['helm template .', 'kustomize build'] } : {}),
    ...(sourceIntegrityResult ? { sourceIntegrityResult } : {}),
  };
}

function randomWorld(random: Random): World {
  const apps = Array.from({ length: 1 + random.int(4) }, (_, index) => randomApplication(random, index));
  const allowed: Partial<AppProject['spec']> = {
    sourceRepos: random.pick([['*'], ['*'], [REPO_URL], ['*', '!https://example.com/other']]),
  };
  const template = random.pick([
    COMMIT_MESSAGE_TEMPLATE,
    '{{ .metadata.drySha }}',
    '',
    '{{ .metadata.',
    '{{ fail "x" }}',
  ]);
  return newWorld(apps, {
    projects: {
      'test-project': newProject(allowed),
      other: { metadata: { name: 'other' }, spec: { sourceRepos: ['*'] } },
      signed: {
        metadata: { name: 'signed' },
        spec: { sourceRepos: ['*'], signatureKeys: [{ keyID: '4AEE18F83AFDEB23' }] },
      },
      missing: { error: 'project not found' },
    },
    revisions: Object.fromEntries(
      apps.map((application) => [
        qualifiedName(application),
        orFailure(
          random,
          { hasChanges: random.chance(0.5), revision: random.pick(['new-sha', 'new-sha', 'old-sha', '']) },
          'no revision',
          0.1,
        ),
      ]),
    ),
    manifests: Object.fromEntries(
      apps.map((application) => [
        qualifiedName(application),
        orFailure(random, randomRendering(random), 'cannot render', 0.06),
      ]),
    ),
    metadata: orFailure(
      random,
      {
        author: 'Jane Doe <jane@example.com>',
        date: '2025-06-01T12:34:56Z',
        message: random.pick(['Change', 'Change\n\nbody\nCo-authored-by: Joe <joe@example.com>\n', '']),
      },
      'no metadata',
    ),
    readRepo: orFailure(random, { repo: REPO_URL, username: 'read' }, 'no repository'),
    writeRepo: random.chance(0.1)
      ? null
      : orFailure(random, { repo: REPO_URL, username: 'write' }, 'no credentials'),
    settings: {
      trackingMethod: random.pick(['', 'label', 'annotation', 'annotation+label']),
      commitTemplate: orFailure(
        random,
        random.chance(0.8) ? COMMIT_MESSAGE_TEMPLATE : template,
        'no template',
      ),
      readmeTemplate: orFailure(random, README_TEMPLATE, 'no readme template'),
      authorName: orFailure(random, random.pick(['', 'Bot']), 'no name'),
      authorEmail: orFailure(random, random.pick(['', 'bot@example.com']), 'no address'),
    },
    commit: orFailure(random, 'def456', 'cannot commit', 0.1),
  });
}

test('decides like the original', async () => {
  const random = new Random(SEED);
  const worlds = Array.from({ length: COUNT }, () => randomWorld(random));
  const calls = worlds.map((world): OracleCall => ({ op: 'hydrator', p: { ...world, evaluate: 0 } }));
  const answers = originalAnswers('hydrator/decisions', calls, ORACLE);
  for (const [index, world] of worlds.entries()) {
    const { hydrator, events, reasons, world: actual } = hydratorIn(world);
    const [application] = actual.apps;
    assert.ok(application);
    const isQueued = (await hydrator.evaluate(application)) !== undefined;
    const { result } = answers[index] as {
      result: { reason: string; isQueued: boolean; events: Event[] | null };
    };
    assert.deepEqual(
      { reason: reasons.at(-1), isQueued, events: comparable(events) },
      { ...result, events: comparable(result.events ?? []) },
      stringifyJson(calls[index]),
    );
  }
});

test('hydrates like the original', async () => {
  const random = new Random(SEED + 1);
  const worlds = Array.from({ length: COUNT }, () => randomWorld(random));
  const calls = worlds.map((world): OracleCall => ({ op: 'hydrator', p: { ...world, hydrate: 0 } }));
  const answers = originalAnswers('hydrator/hydrations', calls, ORACLE);
  for (const [index, world] of worlds.entries()) {
    const { hydrator, events, world: actual } = hydratorIn(world);
    const [application] = actual.apps;
    assert.ok(application);
    await hydrator.hydrate(await keyOf(application));
    const { result } = answers[index] as { result: { events: Event[] | null } };
    assert.deepEqual(comparable(events), comparable(result.events ?? []), stringifyJson(calls[index]));
  }
});
