/** The whole controller with an API server in memory: what wakes it, and how it deals with trouble. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ApplicationSetController,
  type ApplicationSetControllerOptions,
} from '../../src/applicationset/controller/controller.ts';
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import { getArray, getObject, getString, isObject } from '../../src/json/index.ts';
import { annotationOf, type KubernetesObject, nameOf } from '../../src/kube/types.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { FakeKubernetes } from './fake-kubernetes.ts';
import { appSet, cluster, DEFAULTS, live, template } from './scenarios.ts';
import { SETTINGS, settingsSource } from './world.ts';

const REFRESH = 'argocd.argoproj.io/application-set-refresh';
const RESOURCES = 'resources-finalizer.argocd.argoproj.io';
const APPSET = { group: 'argoproj.io', version: 'v1alpha1', name: 'applicationsets' };
const APP = { group: 'argoproj.io', version: 'v1alpha1', name: 'applications' };
const IN_ARGOCD = { namespace: 'argocd' };

/** Without finalizers, Applications are gone as soon as they are deleted. */
const VANISH = { syncPolicy: { preserveResourcesOnDeletion: true } };

const named = (names: string[], spec: object = {}, metadata: object = {}): KubernetesObject =>
  appSet(
    {
      generators: [{ list: { elements: names.map((name) => ({ name })) } }],
      template: template('{{name}}'),
      ...VANISH,
      ...spec,
    },
    metadata,
  );

interface Running {
  kube: FakeKubernetes;
  controller: ApplicationSetController;
  /** Waits until something is true. */
  until(what: string, isTrue: () => boolean): Promise<void>;
  /** Names of the Applications. */
  names(): string[];
  /** The status of the ApplicationSet `guestbook`. */
  status(): object;
}

/** Runs the controller during a test and expects that it stops cleanly. */
async function withController(
  objects: KubernetesObject[],
  options: Partial<ApplicationSetControllerOptions>,
  use: (running: Running) => Promise<void>,
): Promise<void> {
  const kube = new FakeKubernetes([...SETTINGS, ...DEFAULTS, ...objects]);
  const settings = await SettingsManager.open(settingsSource(kube));
  const stop = new AbortController();
  const refuse = async (): Promise<never> => {
    throw new Error('not used');
  };
  const controller = new ApplicationSetController({
    kube,
    settings,
    repositories: {
      getGitFiles: refuse,
      getGitDirectories: refuse,
      getOciFiles: refuse,
      getOciDirectories: refuse,
    },
    env: {},
    ...options,
  });
  const running = controller.run(stop.signal);
  const until = async (what: string, isTrue: () => boolean): Promise<void> => {
    for (let i = 0; i < 5000; i++) {
      if (isTrue()) return;
      await sleep(2);
    }
    assert.fail(`never: ${what}`);
  };
  try {
    await use({
      kube,
      controller,
      until,
      names: () => kube.all('applications').map(nameOf),
      status: () => getObject(kube.all('applicationsets')[0], 'status') ?? {},
    });
  } finally {
    stop.abort();
    const [result] = await Promise.allSettled([running]);
    await settings.close();
    if (result.status === 'rejected') assert.ok(stop.signal.aborted);
  }
}

/** Long enough for the controller to do something that it should not do. */
const settle = (): Promise<unknown> => sleep(60);

test('follows ApplicationSets and Applications', async () => {
  await withController([named(['a', 'b'])], {}, async ({ kube, controller, until, names }) => {
    await until('both exist', () => names().length === 2);
    assert.equal(controller.isReady, true);
    await until('the events are written', () => kube.all('events').length === 2);
    const [event] = kube.all('events');
    assert.match(nameOf(event ?? {}), /^guestbook\.[0-9a-f]{16}$/);
    assert.equal(event?.['reason'], 'created');
    assert.deepEqual(getObject(event, 'involvedObject')?.['name'], 'guestbook');

    kube.put(named(['b', 'c'], { template: template('{{name}}', { revisionHistoryLimit: 3 }) }));
    await until('it follows a change', () => names().join() === 'b,c');
    await until(
      'it updates',
      () => getObject(kube.all('applications')[0], 'spec')?.['revisionHistoryLimit'] === 3,
    );

    await kube.patch(APP, 'b', 'merge', { spec: { project: 'other' } }, IN_ARGOCD);
    await until('it takes a change back', () =>
      kube.all('applications').every((app) => getString(app, 'spec', 'project') === 'default'),
    );
    kube.drop('applications/argocd/c');
    await until('it creates a deleted Application again', () => names().join() === 'b,c');
  });
});

test('comes to rest and does not answer its own writes', async () => {
  await withController([named(['a', 'b'])], { progressiveSyncs: true }, async ({ kube, until, names }) => {
    await until('both exist', () => names().length === 2);
    await settle();
    const count = kube.writes.length;
    await settle();
    assert.equal(kube.writes.length, count);
    assert.deepEqual(kube.writes, [
      'create applications/argocd/a',
      'create applications/argocd/b',
      'update applicationsets/argocd/guestbook status',
      'update applicationsets/argocd/guestbook status',
    ]);
    kube.writes.length = 0;
    // Somebody else changes the status only.
    await kube.patch(APP, 'a', 'merge', { status: { reconciledAt: '2024-01-01T00:00:00Z' } }, IN_ARGOCD);
    await settle();
    assert.deepEqual(kube.writes, ['patch applications/argocd/a']);
  });
});

test('refreshes on request', async () => {
  await withController([named(['a'])], {}, async ({ kube, until, names }) => {
    await until('it exists', () => names().length === 1);
    await settle();
    await kube.patch(
      APPSET,
      'guestbook',
      'merge',
      { metadata: { annotations: { [REFRESH]: 'true' } } },
      IN_ARGOCD,
    );
    await until(
      'the annotation is gone',
      () => annotationOf(kube.all('applicationsets')[0] ?? {}, REFRESH) === undefined,
    );
    await settle();
    assert.equal(kube.writes.filter((write) => write.startsWith('patch applicationsets')).length, 2);
  });
});

test('refreshes when a webhook asks for it', async () => {
  await withController([named(['a'])], {}, async ({ kube, controller, until, names }) => {
    await until('it exists', () => names().length === 1);
    await settle();
    const [set] = controller.appSets();
    assert.ok(set);
    const seen: unknown[] = [];
    kube.onRequest = (verb, resource) => {
      if (verb === 'patch' && resource === 'applicationsets')
        seen.push(annotationOf(kube.all(resource)[0] ?? {}, REFRESH));
    };
    await controller.requestRefresh(set, AbortSignal.timeout(1000));
    await until('it is refreshed', () => seen.length === 2);
    await settle();
    assert.equal(annotationOf(kube.all('applicationsets')[0] ?? {}, REFRESH), undefined);
    assert.match(controller.metrics.render(), /workqueue_adds_total\{.*name="applicationset"/);
  });
});

test('notices clusters', async () => {
  const everywhere = appSet({ generators: [{ clusters: {} }], template: template('{{name}}'), ...VANISH });
  await withController([everywhere], {}, async ({ kube, until, names }) => {
    await until('there is one for the cluster itself', () => names().join() === 'in-cluster');
    kube.put(cluster('west', 'https://west.example.com'));
    await until('there is one for the new cluster', () => names().join() === 'in-cluster,west');
    kube.drop('secrets/argocd/cluster-west');
    await until('it is deleted', () => names().join() === 'in-cluster');
  });
});

test('looks again after some time', async () => {
  const duck = (...names: string[]): KubernetesObject => ({
    apiVersion: 'example.com/v1',
    kind: 'Duck',
    metadata: { name: 'quak', namespace: 'argocd' },
    status: { decisions: names.map((clusterName) => ({ clusterName })) },
  });
  const map: KubernetesObject = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'ducks', namespace: 'argocd' },
    data: {
      apiVersion: 'example.com/v1',
      kind: 'ducks',
      statusListKey: 'decisions',
      matchKey: 'clusterName',
    },
  };
  const decisions = appSet({
    generators: [
      { clusterDecisionResource: { configMapRef: 'ducks', name: 'quak', requeueAfterSeconds: 1 } },
    ],
    template: template('{{clusterName}}'),
    ...VANISH,
  });
  const objects = [
    map,
    duck('west'),
    cluster('west', 'https://w.example.com'),
    cluster('east', 'https://e.example.com'),
  ];
  await withController([decisions, ...objects], {}, async ({ kube, until, names }) => {
    await until('it follows the decision', () => names().join() === 'west');
    kube.put(duck('east'));
    await until('it notices another decision', () => names().join() === 'east');
  });
});

test('works in several namespaces', async () => {
  const one = (namespace: string): KubernetesObject =>
    named(['a'], { template: template('a', { project: 'default' }) }, { namespace, uid: `${namespace}-uid` });
  const project: KubernetesObject = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'default', namespace: 'argocd' },
    spec: { sourceRepos: ['*'], destinations: [{ server: '*', namespace: '*' }], sourceNamespaces: ['*'] },
  };
  const namespaces = ['team-*', '/^other-[0-9]$/'];
  await withController(
    ['argocd', 'team-a', 'other-1', 'other-x', 'kube-system'].map(one).concat(project),
    { namespaces, scm: { enabled: false } },
    async ({ kube, controller, until, names }) => {
      await until('all exist', () => names().length === 3);
      await settle();
      assert.deepEqual(
        kube.all('applications').map((app) => app.metadata?.namespace),
        ['argocd', 'other-1', 'team-a'],
      );
      assert.deepEqual([...controller.appSets()].map((set) => set.metadata.namespace).sort(), [
        'argocd',
        'other-1',
        'team-a',
      ]);
      assert.equal(controller.isNamespaceAllowed('other-1'), true);
      assert.equal(controller.isNamespaceAllowed('other-x'), false);
    },
  );
});

test('only looks after its own namespace by default', async () => {
  const other = named(['b'], {}, { namespace: 'team-a' });
  await withController([named(['a']), other], {}, async ({ until, names }) => {
    await until('it exists', () => names().length === 1);
    await settle();
    assert.deepEqual(names(), ['a']);
  });
});

test('only works while it is the leader', async () => {
  await withController(
    [named(['a'])],
    { leaderElection: true },
    async ({ kube, controller, until, names }) => {
      await until('it exists', () => names().length === 1);
      assert.equal(controller.isReady, true);
      assert.equal(kube.all('leases').length, 1);
    },
  );
  const lease: KubernetesObject = {
    apiVersion: 'coordination.k8s.io/v1',
    kind: 'Lease',
    metadata: { name: '58ac56fa.applicationsets.argoproj.io', namespace: 'argocd' },
    spec: { holderIdentity: 'other', leaseDurationSeconds: 15 },
  };
  const both = [named(['a']), lease];
  await withController(both, { leaderElection: true }, async ({ controller, until, names }) => {
    await until('it is ready', () => controller.isReady);
    // Others may send webhooks to any replica.
    assert.equal([...controller.appSets()].length, 1);
    await settle();
    assert.deepEqual(names(), []);
  });
});

test('checks options', async () => {
  const message =
    /^ArgoError: When enabling applicationset in any namespace using applicationset-namespaces, you must/;
  await assert.rejects(
    withController([], { namespaces: ['team-*'] }, async () => {}),
    message,
  );
  await assert.rejects(
    withController([], { policy: 'delete' }, async () => {}),
    /Policy value can be: sync, create-only, create-update, create-delete, default value: sync/,
  );
  const allowed = { namespaces: ['team-*'], scm: { allowedProviders: ['https://git.example.com'] } };
  await withController([], allowed, async ({ controller, until }) => {
    await until('it is ready', () => controller.isReady);
  });
});

test('writes nothing in dry-run mode', async () => {
  const objects = [named(['a']), live('b'), live('a', { spec: { project: 'other' } })];
  await withController(objects, { dryRun: true }, async ({ kube, controller, until }) => {
    let created = 0;
    kube.onRequest = (verb, resource) => {
      if (verb === 'delete' && resource === 'applications') created++;
    };
    await until('it is ready', () => controller.isReady);
    await until('it has worked', () => created > 0);
    await settle();
    assert.deepEqual(kube.writes, []);
  });
});

test('tries again after errors of the API server', async () => {
  let failures = 3;
  await withController([named(['a'])], {}, async ({ kube, until, names }) => {
    kube.onRequest = (verb, resource) => {
      if (verb !== 'create' || resource !== 'applications' || failures === 0) return;
      failures--;
      throw new KubernetesApiError('try later', 500, 'InternalError');
    };
    await until('it exists', () => names().length === 1);
    assert.equal(failures, 0);
  });
});

test('writes the status when somebody else changes the ApplicationSet', async () => {
  let changes = 0;
  await withController([named(['a'])], {}, async ({ kube, until, status }) => {
    kube.onRequest = (verb, resource) => {
      if (verb !== 'update' || resource !== 'applicationsets' || changes >= 2) return;
      changes++;
      const [current] = kube.all('applicationsets');
      if (current)
        kube.put({ ...current, metadata: { ...current.metadata, labels: { change: String(changes) } } });
    };
    await until('the status is there', () => getArray(status(), 'conditions').length === 3);
    assert.equal(changes, 2);
    assert.equal(kube.all('applicationsets')[0]?.metadata?.labels?.['change'], '2');
  });
});

test('forgets an Application that is gone', async () => {
  await withController([named(['a', 'b'])], {}, async ({ kube, until, names }) => {
    await until('both exist', () => names().length === 2);
    await settle();
    // Gone without the controller being told, as after a lost event.
    let isGone = true;
    kube.onRequest = (verb, resource, name) => {
      if (isGone && resource === 'applications' && name === 'a' && ['patch', 'delete'].includes(verb))
        throw new KubernetesApiError('applications.argoproj.io "a" not found', 404, 'NotFound');
      if (verb === 'create') isGone = false;
    };
    kube.put(named(['b']));
    await until('the status is current', () => {
      const [current] = kube.all('applicationsets');
      return getArray(current, 'status', 'resources').length === 1;
    });
  });
});

const seconds = (): string => `${new Date().toISOString().slice(0, 19)}Z`;

/** Does what the application controller would do: answers to a refresh and runs operations. */
function simulateSyncs(kube: FakeKubernetes, log: string[]): () => Promise<void> {
  const stop = new AbortController();
  const look = async (): Promise<void> => {
    for (const object of kube.all('applications')) {
      const name = nameOf(object);
      const isNew = getObject(object, 'status', 'sync')?.['revision'] === undefined;
      if (isNew || annotationOf(object, 'argocd.argoproj.io/refresh')) {
        const sync = { status: 'OutOfSync', revision: 'one' };
        const status = { reconciledAt: seconds(), ...(isNew && { sync, health: { status: 'Missing' } }) };
        const annotations = { 'argocd.argoproj.io/refresh': null };
        await kube.patch(APP, name, 'merge', { metadata: { annotations }, status }, IN_ARGOCD);
      } else if (isObject(object['operation'])) {
        log.push(`sync ${name} ${getString(object, 'operation', 'sync', 'revision')}`);
        // A sync only counts when it starts later than the second in which it was asked for.
        await sleep(1100);
        const running = {
          health: { status: 'Progressing' },
          reconciledAt: seconds(),
          operationState: { phase: 'Running', startedAt: seconds(), operation: {} },
        };
        await kube.patch(APP, name, 'merge', { status: running }, IN_ARGOCD);
        await sleep(50);
        const status = {
          sync: { status: 'Synced', revision: 'one' },
          health: { status: 'Healthy' },
          reconciledAt: seconds(),
          operationState: { phase: 'Succeeded' },
        };
        await kube.patch(APP, name, 'merge', { operation: null, status }, IN_ARGOCD);
      }
    }
  };
  const work = async (): Promise<void> => {
    while (!stop.signal.aborted) {
      await look();
      await sleep(5);
    }
  };
  const working = work();
  return async () => {
    stop.abort();
    await working;
  };
}

test('completes a rollout, and deletes in reverse order', async () => {
  const steps = ['dev', 'prod'].map((env) => ({
    matchExpressions: [{ key: 'env', operator: 'In', values: [env] }],
  }));
  const rollout = appSet({
    generators: [
      {
        list: {
          elements: [
            { name: 'a', env: 'dev' },
            { name: 'b', env: 'prod' },
          ],
        },
      },
    ],
    template: template('{{name}}', {}, { labels: { env: '{{env}}' } }),
    ...VANISH,
    strategy: { type: 'RollingSync', deletionOrder: 'Reverse', rollingSync: { steps } },
  });
  await withController(
    [rollout],
    { progressiveSyncs: true, refreshGracePeriodSeconds: 0 },
    async (running) => {
      const { kube, until, names, status, controller } = running;
      await until('both exist', () => names().length === 2);
      const log: string[] = [];
      const stop = simulateSyncs(kube, log);
      await until('all are healthy', () => {
        const all = getArray(status(), 'applicationStatus');
        return all.length === 2 && all.every((entry) => getString(entry, 'status') === 'Healthy');
      });
      await stop();
      assert.deepEqual(log, ['sync a one', 'sync b one']);
      await until('the rollout is done', () =>
        getArray(status(), 'conditions').some(
          (item) => getString(item, 'type') === 'RolloutProgressing' && getString(item, 'status') === 'False',
        ),
      );
      const text = controller.metrics.render();
      assert.match(
        text,
        /argocd_appset_progressive_sync_syncs_triggered_total\{name="guestbook",namespace="argocd",step="2"\} \d+/,
      );
      assert.match(
        text,
        /argocd_appset_progressive_sync_app_status\{name="guestbook",namespace="argocd",progressiveStatus="Healthy",step="1"\} 1/,
      );
      assert.match(text, /argocd_appset_reconcile_count\{name="guestbook",namespace="argocd"\} \d+/);

      assert.deepEqual(kube.all('applicationsets')[0]?.metadata?.finalizers, [RESOURCES]);
      kube.writes.length = 0;
      await kube.delete(APPSET, 'guestbook', IN_ARGOCD);
      await until(
        'everything is gone',
        () => names().length === 0 && kube.all('applicationsets').length === 0,
      );
      assert.deepEqual(
        kube.writes.filter((write) => write.startsWith('delete applications/')),
        ['delete applications/argocd/b', 'delete applications/argocd/a'],
      );
    },
  );
});

test('ends while it is working', async () => {
  let requests = 0;
  await withController([named(['a'])], {}, async ({ kube, until }) => {
    kube.onRequest = (verb) => {
      if (verb !== 'create') return;
      requests++;
      throw new KubernetesApiError('try later', 503, 'ServiceUnavailable');
    };
    await until('it works', () => requests > 0);
  });
  const count = requests;
  await settle();
  assert.equal(requests, count);
});
