import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, HydrateOperation, SourceHydratorStatus } from '../../src/api/types.ts';
import { HYDRATE_ANNOTATION, qualifiedName } from '../../src/application/index.ts';
import { sleep } from '../../src/async.ts';
import { ArgoError } from '../../src/errors.ts';
import { hydrationProcessors } from '../../src/hydrator/index.ts';
import { hydrationKey } from '../../src/hydrator/key.ts';
import { errorOfOthers, isRootPath } from '../../src/hydrator/validation.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import {
  type Event,
  hydratorIn,
  keyOf,
  newApplication,
  newHydrator,
  newProject,
  newWorld,
  REPO_URL,
  type World,
} from './world.ts';

const HYDRATOR = newHydrator();

/** An application whose last hydration is described by `operation`. */
function hydrated(
  operation: Partial<HydrateOperation>,
  status: SourceHydratorStatus = {},
  request?: string,
): Application {
  const application = newApplication();
  return {
    ...application,
    metadata: {
      ...application.metadata,
      ...(request === undefined ? {} : { annotations: { [HYDRATE_ANNOTATION]: request } }),
    },
    status: {
      sourceHydrator: {
        currentOperation: { phase: 'Hydrated', message: '', sourceHydrator: HYDRATOR, ...operation },
        ...status,
      },
    },
  };
}

const namesOf = (events: readonly Event[]): string[] => events.map(([name]) => name);

/** The hydration statuses that were stored for an application. */
const statusesOf = (events: readonly Event[], name: string): SourceHydratorStatus[] =>
  events.flatMap(([event, application, status]) =>
    event === 'save' && application === name ? [status as SourceHydratorStatus] : [],
  );

async function hydrate(apps: Application[], changes: Partial<World> = {}): Promise<Event[]> {
  const { hydrator, events, world } = hydratorIn(newWorld(apps, changes));
  assert.ok(world.apps[0]);
  await hydrator.hydrate(await keyOf(world.apps[0]));
  return events;
}

/** The last message of each application. */
const messagesOf = (events: readonly Event[], apps: readonly Application[]): (string | undefined)[] =>
  apps.map((app) => statusesOf(events, qualifiedName(app)).at(-1)?.currentOperation?.message);

test('decides from the status and the annotations', async () => {
  // The cases of Test_appNeedsHydration: application, answer of the revision check, whether hydration is needed,
  // reason, and whether the check looks for the newest commit.
  type Check = { hasChanges: boolean; revision: string } | { error: string };
  const changed = { hasChanges: true, revision: 'new-sha' };
  const same = { hasChanges: false, revision: 'same-sha' };
  const { status: _, ...plain } = newApplication();
  const failed: Partial<HydrateOperation> = { phase: 'Failed', startedAt: '@0', finishedAt: '@0' };
  const cases: [string, Application, Check | undefined, boolean, string, boolean?][] = [
    ['no operation', plain, undefined, true, 'no previous hydrate operation'],
    [
      'running',
      hydrated({ phase: 'Hydrating', startedAt: '@0' }),
      undefined,
      false,
      'hydration operation already in progress',
    ],
    ['hard', hydrated({}, {}, 'hard'), undefined, true, 'hard hydrate requested'],
    [
      'normal with changes',
      hydrated({}, { lastComparedDryRevision: 'old-sha' }, 'normal'),
      changed,
      true,
      'new revision may have changes',
      true,
    ],
    [
      'normal without changes',
      hydrated({}, { lastComparedDryRevision: 'same-sha' }, 'normal'),
      same,
      false,
      'hydration not needed',
      true,
    ],
    [
      'other settings',
      hydrated({
        sourceHydrator: { ...HYDRATOR, drySource: { ...HYDRATOR.drySource, repoURL: 'something new' } },
      }),
      undefined,
      true,
      'spec.sourceHydrator differs',
    ],
    [
      'failed long ago',
      hydrated({ ...failed, finishedAt: '@60' }),
      undefined,
      true,
      'previous hydrate operation failed more than 2 minutes ago',
    ],
    ['failed just now', hydrated(failed), undefined, false, 'previous hydrate operation failed'],
    [
      'failed without a time',
      hydrated({ phase: 'Failed', startedAt: '@0' }),
      undefined,
      false,
      'previous hydrate operation failed',
    ],
    [
      'failed and requested',
      hydrated(failed, {}, 'normal'),
      undefined,
      true,
      'retrying previous failed hydration',
    ],
    [
      'failed, new commit',
      hydrated(failed, { lastComparedDryRevision: 'abc123' }),
      changed,
      true,
      'new revision may have changes',
      false,
    ],
    [
      'new commit',
      hydrated({}, { lastComparedDryRevision: 'old-sha' }),
      changed,
      true,
      'new revision may have changes',
      false,
    ],
    [
      'same commit',
      hydrated({}, { lastComparedDryRevision: 'same-sha' }),
      same,
      false,
      'hydration not needed',
      false,
    ],
    [
      'unknown commit',
      hydrated({}, { lastComparedDryRevision: 'old-sha' }),
      { error: 'x' },
      false,
      'cannot determine if hydration is needed',
      false,
    ],
  ];
  for (const [name, app, check, isNeeded, reason, noRevisionCache] of cases) {
    const revisions = check ? { [qualifiedName(app)]: check } : {};
    const { hydrator, events, reasons, world } = hydratorIn(newWorld([app], { revisions }));
    assert.ok(world.apps[0]);
    const key = await hydrator.evaluate(world.apps[0]);
    assert.equal(key, isNeeded ? hydrationKey(HYDRATOR) : undefined, name);
    assert.equal(reasons.at(-1), reason, name);
    const checks = events.filter(([event]) => event === 'checkRevisions').map((event) => event.at(-1));
    assert.deepEqual(checks, check ? [noRevisionCache] : [], name);
    const isRunning = reason === 'hydration operation already in progress';
    assert.equal(namesOf(events).includes('consumeRequest'), !isNeeded && !isRunning, name);
  }
});

test('does nothing for an application without a hydrator', async () => {
  const { sourceHydrator: _, ...spec } = newApplication().spec;
  const { hydrator, events } = hydratorIn(newWorld([]));
  assert.equal(await hydrator.evaluate(newApplication('x', { spec })), undefined);
  assert.deepEqual(events, []);
});

test('stores the commit it has looked at without changing the rest', async () => {
  const app = hydrated({ startedAt: '@30' }, { lastComparedDryRevision: 'old-sha' });
  const { hydrator, events, world } = hydratorIn(newWorld([app]));
  assert.ok(world.apps[0]);
  assert.ok(await hydrator.evaluate(world.apps[0]));
  assert.deepEqual(statusesOf(events, 'default/test-app'), [
    { ...world.apps[0].status?.sourceHydrator, lastComparedDryRevision: 'new-sha' },
  ]);
  assert.deepEqual(namesOf(events), ['checkRevisions', 'save']);
});

test('groups applications by their repositories and branches', () => {
  const key = (repoURL: string, path: string, changes = {}): string =>
    hydrationKey({
      drySource: { repoURL, targetRevision: 'main', path },
      syncSource: { targetBranch: 'main', path },
      ...changes,
    });
  const expected = key('https://example.com/repo', 'app1');
  assert.equal(key('https://example.com/repo.git', 'app2'), expected);
  assert.equal(key('https://example.com/repo', 'x', { hydrateTo: { targetBranch: 'main' } }), expected);
  assert.notEqual(key('https://example.com/repo', 'x', { hydrateTo: { targetBranch: 'next' } }), expected);
  assert.notEqual(key('https://example.com/other', 'app1'), expected);
});

test('knows the paths that mean the top of a repository', () => {
  for (const path of ['', '.', '/', './', '//', 'a/..', '././']) assert.ok(isRootPath(path), path);
  for (const path of ['app', 'app/', 'app/config', '..', '../', '.a', './a'])
    assert.ok(!isRootPath(path), path);
});

test('says which applications have errors', () => {
  const messageOf = (...names: string[]): string =>
    errorOfOthers(new Map(names.map((name) => [name, '']))).message;
  assert.equal(messageOf('default/app1'), 'cannot hydrate because application default/app1 has an error');
  assert.equal(
    messageOf('default/app2', 'default/app1', 'default/app3'),
    'cannot hydrate because application default/app1 and 2 more have errors',
  );
});

test('refuses applications that must not be hydrated', async () => {
  const [app1, app2] = [newApplication('app1'), newApplication('app2')];
  const withPath = (path: string): Application => {
    const app = newApplication('app3');
    return {
      ...app,
      spec: { ...app.spec, sourceHydrator: { ...HYDRATOR, syncSource: { targetBranch: 'hydrated', path } } },
    };
  };
  const generic = 'Failed to hydrate: cannot hydrate because application default/app3 has an error';
  const same = (other: string): string =>
    `Failed to hydrate: app default/${other} hydrator uses the same destination: repo=${REPO_URL}, path=app1`;
  const cases: [Application[], Partial<World>, string[]][] = [
    [
      [app1],
      { projects: { 'test-project': { error: 'project error' } } },
      ['Failed to hydrate: failed to get project "test-project": project error'],
    ],
    [
      [app1],
      { projects: { 'test-project': newProject({ sourceRepos: ['not-allowed'] }) } },
      [`Failed to hydrate: application repo ${REPO_URL} is not permitted in project 'test-project'`],
    ],
    [
      [app1, withPath('.'), app2],
      {},
      [
        generic,
        'Failed to hydrate: app is configured to hydrate to the repository root (branch "hydrated-next", path ".") which is not allowed',
        generic,
      ],
    ],
    [[app1, withPath('app1')], {}, [same('app3'), same('app1')]],
  ];
  for (const [apps, changes, messages] of cases) {
    const events = await hydrate(apps, changes);
    assert.deepEqual(messagesOf(events, apps), messages);
    assert.ok(!namesOf(events).includes('load'));
    for (const app of apps) {
      const phases = statusesOf(events, qualifiedName(app)).map((status) => status.currentOperation?.phase);
      assert.deepEqual(phases, ['Hydrating', 'Failed']);
    }
  }
});

test('commits the manifests of all applications in the group', async () => {
  const apps = Array.from({ length: 45 }, (_, index) => newApplication(`app-${index}`));
  let running = 0;
  let most = 0;
  const { hydrator, events, world } = hydratorIn(newWorld(apps), {
    manifests: {
      checkRevisions: async () => assert.fail(),
      async load({ application, revisions, sendRuntimeState, noCache, noRevisionCache }) {
        assert.deepEqual([sendRuntimeState, noCache, noRevisionCache], [false, true, true]);
        most = Math.max(most, ++running);
        await sleep(Math.random() * 10);
        running--;
        const name = application.metadata.name ?? '';
        assert.deepEqual(revisions, [name === 'app-0' ? 'main' : 'abc123']);
        return {
          objects: [{ kind: 'ConfigMap', metadata: { name } } as KubernetesObject],
          responses: [{ revision: 'abc123' }],
        };
      },
    },
  });
  assert.ok(world.apps[0]);
  await hydrator.hydrate(await keyOf(world.apps[0]));
  const [commit, ...others] = events.filter(([event]) => event === 'commit');
  assert.equal(others.length, 0);
  assert.deepEqual(commit?.[1], {
    repo: { repo: REPO_URL, username: 'write' },
    syncBranch: 'hydrated',
    targetBranch: 'hydrated-next',
    drySha: 'abc123',
    commitMessage: 'abc123: Change it',
    paths: apps.map(({ metadata: { name } }) => ({
      path: name,
      manifests: [{ manifestJSON: `{"kind":"ConfigMap","metadata":{"name":"${name}"}}` }],
      commands: [],
    })),
    dryCommitMetadata: newWorld([]).metadata,
    readmeMessage: 'readme template',
    authorName: '',
    authorEmail: '',
  });
  assert.ok(most > 1 && most <= 20, `${most} at once`);
  for (const app of apps) {
    const [marked, stored] = statusesOf(events, qualifiedName(app));
    const startedAt = marked?.currentOperation?.startedAt;
    assert.ok(startedAt && stored?.currentOperation?.finishedAt);
    const result = { drySHA: 'abc123', hydratedSHA: 'def456', sourceHydrator: app.spec.sourceHydrator };
    const { finishedAt } = stored.currentOperation;
    assert.deepEqual(stored, {
      currentOperation: { startedAt, finishedAt, phase: 'Hydrated', message: '', ...result },
      lastComparedDryRevision: 'abc123',
      lastSuccessfulOperation: result,
    });
  }
  // All are marked before the work begins, and none is finished before it ends.
  const phaseAt = (from: number, to?: number): Set<unknown> =>
    new Set(
      events
        .slice(from, to)
        .flatMap(
          ([, , status]) => (status as SourceHydratorStatus | undefined)?.currentOperation?.phase ?? [],
        ),
    );
  const start = events.findIndex(([event]) => event === 'getRepository');
  assert.deepEqual([[...phaseAt(0, start)], [...phaseAt(start)]], [['Hydrating'], ['Hydrated']]);
});

test('does not commit the same dry commit again', async () => {
  const result = { drySHA: 'abc123', hydratedSHA: 'old', sourceHydrator: HYDRATOR };
  const events = await hydrate([hydrated({}, { lastSuccessfulOperation: result })]);
  assert.deepEqual(namesOf(events), ['save', 'load', 'save', 'consumeRequest', 'refresh']);
  assert.equal(statusesOf(events, 'default/test-app').at(-1)?.currentOperation?.hydratedSHA, 'old');
});

test('stops rendering when an application fails', async () => {
  const apps = [newApplication('app-0'), newApplication('app-1'), newApplication('app-2')];
  const { hydrator, events, world } = hydratorIn(newWorld(apps), {
    manifests: {
      checkRevisions: async () => assert.fail(),
      async load({ application, signal }) {
        if (application.metadata.name === 'app-1') throw new ArgoError('INTERNAL', 'cannot render');
        // Without the signal this would take too long for the test.
        if (application.metadata.name === 'app-2') await sleep(100_000, signal);
        return { objects: [], responses: [{ revision: 'abc123' }] };
      },
    },
  });
  assert.ok(world.apps[0]);
  await hydrator.hydrate(await keyOf(world.apps[0]));
  const generic = 'Failed to hydrate: cannot hydrate because application default/app-1 has an error';
  assert.deepEqual(messagesOf(events, apps), [
    generic,
    'Failed to hydrate: failed to get manifests: failed to get repo objects for app "default/app-1": failed to get repo objects: cannot render',
    generic,
  ]);
  assert.ok(!namesOf(events).includes('commit'));
  // The next commit is tried at once, this one only after a pause.
  const { currentOperation, lastComparedDryRevision } = statusesOf(events, 'default/app-0').at(-1) ?? {};
  assert.deepEqual([currentOperation?.drySHA, lastComparedDryRevision], ['abc123', 'abc123']);
});

test('an aborted hydration does not count as failed', async () => {
  const apps = [newApplication('app-0'), newApplication('app-1')];
  const response = { objects: [], responses: [{ revision: 'abc123' }] };
  for (const stage of ['load', 'load others', 'commit']) {
    const abort = new AbortController();
    const hang = async (signal: AbortSignal | undefined): Promise<never> => {
      abort.abort();
      await sleep(100_000, signal);
      assert.fail('not aborted');
    };
    const { hydrator, events, world } = hydratorIn(newWorld(apps), {
      manifests: {
        checkRevisions: async () => assert.fail(),
        load: async ({ application, signal }) => {
          const isFirst = application.metadata.name === 'app-0';
          return stage === (isFirst ? 'load' : 'load others') ? await hang(signal) : response;
        },
      },
      commitService: { commitHydratedManifests: (_, options) => hang(options?.signal) },
    });
    assert.ok(world.apps[0]);
    const key = await keyOf(world.apps[0]);
    await assert.rejects(hydrator.hydrate(key, abort.signal), { code: 'ABORTED' }, stage);
    for (const app of apps) {
      const phases = statusesOf(events, qualifiedName(app)).map((status) => status.currentOperation?.phase);
      assert.deepEqual(phases, ['Hydrating']);
    }
    assert.ok(!namesOf(events).includes('consumeRequest'));
  }
});

test('an aborted check does not remove the request', async () => {
  const app = hydrated({}, { lastComparedDryRevision: 'old-sha' }, 'normal');
  const abort = new AbortController();
  const { hydrator, events } = hydratorIn(newWorld([app]), {
    manifests: {
      load: () => assert.fail(),
      async checkRevisions({ signal }) {
        abort.abort();
        await sleep(100_000, signal);
        return assert.fail();
      },
    },
  });
  await assert.rejects(hydrator.evaluate(app, abort.signal), { code: 'ABORTED' });
  assert.deepEqual(events, []);
});

test('works on at least one group at a time', () => {
  const warnings: string[] = [];
  const log = (message: string): void => {
    warnings.push(message);
  };
  const logger = { debug: log, info: log, warn: log, error: log, with: () => logger };
  assert.deepEqual(
    [-1, 0, 1, 5].map((count) => hydrationProcessors(count, logger)),
    [1, 1, 1, 5],
  );
  assert.deepEqual(warnings, [
    'hydration-processors was set to -1; hydration requires at least one worker, using 1 instead',
    'hydration-processors was set to 0; hydration requires at least one worker, using 1 instead',
  ]);
});
