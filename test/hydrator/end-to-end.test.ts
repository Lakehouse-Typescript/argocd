/** The hydrator with a commit server that writes to a real repository, and applications in an API server. */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import {
  HYDRATE_ANNOTATION,
  HYDRATE_TIME_ANNOTATION,
  REFRESH_ANNOTATION,
  REFRESH_TIME_ANNOTATION,
} from '../../src/application/index.ts';
import { ResourceStore, storeKey } from '../../src/application/store.ts';
import { sleep } from '../../src/async.ts';
import { CommitServer } from '../../src/commit/index.ts';
import { ApplicationWriter } from '../../src/controller/application-writer.ts';
import type { Hydrator } from '../../src/hydrator/index.ts';
import { cloneJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { COMMIT_MESSAGE_TEMPLATE, README_TEMPLATE } from '../../src/settings/hydrator-templates.ts';
import { importStream, REPO_URL, Remote } from '../commit/remote.ts';
import { command, temporaryDirectory } from '../git/support.ts';
import { FakeApplications } from '../support/fake-applications.ts';
import { hydratorIn, newApplication, newProject, newWorld } from './world.ts';

/** An application that is hydrated to the branch of a stage. */
function newStage(stage: string, name = stage): Application {
  const application = newApplication(name);
  const sourceHydrator = {
    drySource: { repoURL: REPO_URL, targetRevision: 'main', path: 'base' },
    syncSource: { targetBranch: `env/${stage}`, path: name },
  };
  return { ...application, spec: { ...application.spec, sourceHydrator } };
}

interface Cluster {
  client: FakeApplications;
  store: ResourceStore<Application>;
  hydrator: Hydrator;
  remote: Remote;
  /** The content of the repository that the manifests come from; change it for a new commit. */
  dry: { revision: string; value: string; onLoad?: () => void };
  current: (name: string) => Application;
}

async function newCluster(apps: Application[], env = {}): Promise<Cluster> {
  const remote = new Remote(importStream([{ branch: 'main', files: { 'README.md': '' } }]), env);
  const server = await CommitServer.start({ env: remote.env });
  after(() => server.close());
  const client = new FakeApplications();
  const store = new ResourceStore<Application>();
  store.apply({ type: 'SYNC', objects: apps });
  for (const app of apps) client.applications.set(storeKey(app), cloneJson(app));
  const dry: Cluster['dry'] = { revision: 'dry-1', value: '1' };
  const world = newWorld([], {
    projects: { 'test-project': newProject({ sourceRepos: ['*'] }) },
    settings: {
      trackingMethod: 'annotation',
      commitTemplate: COMMIT_MESSAGE_TEMPLATE,
      readmeTemplate: README_TEMPLATE,
      authorName: '',
      authorEmail: '',
    },
    writeRepo: null,
  });
  const { hydrator } = hydratorIn(world, {
    applications: () => store.values(),
    manifests: {
      checkRevisions: async () => ({ revisions: [dry.revision], haveChanges: true }),
      async load({ application }) {
        dry.onLoad?.();
        const { name } = application.metadata;
        const object = { kind: 'ConfigMap', metadata: { name }, data: { value: dry.value } };
        return { objects: [object as KubernetesObject], responses: [{ revision: dry.revision }] };
      },
    },
    writer: new ApplicationWriter({ client, store, recordEvent: () => undefined }),
    commitService: server,
  });
  const current = (name: string): Application => {
    const application = store.get(`default/${name}`);
    assert.ok(application);
    assert.deepEqual(client.applications.get(`default/${name}`), application);
    return application;
  };
  return { client, store, hydrator, remote, dry, current };
}

const hydrationOf = (application: Application) => application.status?.sourceHydrator;

async function hydrate({ hydrator, current }: Cluster, name: string, signal?: AbortSignal): Promise<void> {
  const key = await hydrator.evaluate(current(name), signal);
  assert.ok(key, `${name} needs hydration`);
  await hydrator.hydrate(key, signal);
}

test('hydrates every commit once', async () => {
  const cluster = await newCluster([newStage('dev', 'app-a'), newStage('dev', 'app-b')]);
  const { remote, dry, current } = cluster;
  await hydrate(cluster, 'app-a');
  const first = remote.git(['rev-parse', 'env/dev']);
  for (const name of ['app-a', 'app-b']) {
    const { currentOperation, lastSuccessfulOperation } = hydrationOf(current(name)) ?? {};
    assert.equal(currentOperation?.phase, 'Hydrated');
    assert.deepEqual(
      [lastSuccessfulOperation?.drySHA, lastSuccessfulOperation?.hydratedSHA],
      ['dry-1', first],
    );
    const { annotations = {} } = current(name).metadata;
    assert.equal(annotations[REFRESH_ANNOTATION], 'normal');
    assert.ok(Date.now() - Date.parse(annotations[REFRESH_TIME_ANNOTATION] ?? '') < 60_000);
  }
  const files = remote.files('env/dev');
  assert.equal(
    files['app-a/manifest.yaml'],
    'data:\n  value: "1"\nkind: ConfigMap\nmetadata:\n  name: app-a',
  );
  assert.ok(files['app-b/manifest.yaml']);
  const metadata = JSON.parse(files['app-a/hydrator.metadata'] ?? '');
  assert.equal(metadata.drySha, 'dry-1');

  // A commit that changes nothing gets a note, one with changes gets a commit.
  dry.revision = 'dry-2';
  await hydrate(cluster, 'app-b');
  assert.equal(hydrationOf(current('app-a'))?.currentOperation?.hydratedSHA, first);
  assert.equal(remote.note(first), '{"drySha":"dry-2"}');
  Object.assign(dry, { revision: 'dry-3', value: '3' });
  await hydrate(cluster, 'app-a');
  const second = remote.git(['rev-parse', 'env/dev']);
  assert.equal(hydrationOf(current('app-b'))?.currentOperation?.hydratedSHA, second);
  assert.equal(remote.git(['rev-parse', 'env/dev~']), first);
  assert.match(remote.git(['log', '-1', '--format=%B', 'env/dev']), /^dry-3: Change it\n\nbody\n/);
});

test('hydrates several branches of a repository at once, also when one is aborted', async () => {
  const stages = ['dev', 'staging', 'prod'];
  // The first commit to `env/staging` hangs before it does anything.
  const directory = temporaryDirectory();
  const marker = join(directory, 'committing');
  const git = command('/', 'sh', ['-c', 'command -v git']);
  const hang = `case "$*" in checkout*env/staging*) [ -e ${marker} ] || { touch ${marker}; exec sleep 60; };; esac`;
  writeFileSync(join(directory, 'git'), `#!/bin/sh\n${hang}\nexec ${git} "$@"\n`, { mode: 0o755 });
  const cluster = await newCluster(
    stages.map((stage) => newStage(stage)),
    { PATH: `${directory}:${process.env.PATH}` },
  );
  const { client, store, hydrator, remote, current } = cluster;
  const abort = new AbortController();
  const work = Promise.all([
    hydrate(cluster, 'dev'),
    assert.rejects(hydrate(cluster, 'staging', abort.signal), { code: 'ABORTED' }),
    hydrate(cluster, 'prod'),
  ]);
  for (let i = 0; i < 1000 && !existsSync(marker); i++) await sleep(10);
  abort.abort();
  await work;
  for (const stage of ['dev', 'prod']) {
    const { currentOperation } = hydrationOf(current(stage)) ?? {};
    assert.equal(currentOperation?.phase, 'Hydrated');
    assert.equal(currentOperation.hydratedSHA, remote.git(['rev-parse', `env/${stage}`]));
    assert.equal(remote.note(currentOperation.hydratedSHA ?? ''), '{"drySha":"dry-1"}');
  }
  assert.ok(!remote.refs().some((ref) => ref.includes('staging')));

  // It counts as running, until nobody can be working on it any more.
  assert.equal(hydrationOf(current('staging'))?.currentOperation?.phase, 'Hydrating');
  assert.equal(await hydrator.evaluate(current('staging')), undefined);
  const startedAt = '2025-01-01T00:00:00Z';
  const changes = { status: { sourceHydrator: { currentOperation: { startedAt } } } };
  store.apply({ type: 'MODIFIED', object: client.write('default/staging', 'merge', changes) });
  await hydrate(cluster, 'staging');
  const { currentOperation } = hydrationOf(current('staging')) ?? {};
  assert.equal(currentOperation?.phase, 'Hydrated');
  assert.equal(currentOperation.startedAt, startedAt);
  assert.equal(currentOperation.hydratedSHA, remote.git(['rev-parse', 'env/staging']));
});

test('stores why a hydration failed, and keeps requests that came in the meantime', async () => {
  const app = newStage('dev');
  app.metadata.annotations = { [HYDRATE_ANNOTATION]: 'normal', [HYDRATE_TIME_ANNOTATION]: 'first' };
  const cluster = await newCluster([app]);
  const { client, store, remote, dry, current } = cluster;
  const hook = join(remote.directory, 'hooks', 'pre-receive');
  mkdirSync(join(remote.directory, 'hooks'), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\necho "not today" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  await hydrate(cluster, 'dev');
  const { currentOperation, lastComparedDryRevision, lastSuccessfulOperation } =
    hydrationOf(current('dev')) ?? {};
  assert.equal(currentOperation?.phase, 'Failed');
  assert.match(
    currentOperation.message,
    /^Failed to hydrate: failed to commit hydrated manifests: failed to checkout sync branch: .*not today/s,
  );
  // The original forgets these two: it copies the old status too late to notice that they are new.
  assert.deepEqual([currentOperation.drySHA, lastComparedDryRevision], ['dry-1', 'dry-1']);
  assert.equal(lastSuccessfulOperation, undefined);
  assert.equal(current('dev').metadata.annotations?.[HYDRATE_ANNOTATION], undefined);

  // Somebody asks again while the retry runs.
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  const request = (time: string): Application =>
    client.write('default/dev', 'merge', {
      metadata: { annotations: { [HYDRATE_ANNOTATION]: 'normal', [HYDRATE_TIME_ANNOTATION]: time } },
    });
  store.apply({ type: 'MODIFIED', object: request('second') });
  dry.onLoad = () => void request('third');
  await hydrate(cluster, 'dev');
  assert.equal(hydrationOf(current('dev'))?.currentOperation?.phase, 'Hydrated');
  assert.equal(current('dev').metadata.annotations?.[HYDRATE_TIME_ANNOTATION], 'third');
});

test('asks for a refresh again after a conflict', async () => {
  for (const [conflicts, isRefreshed] of [
    [4, true],
    [5, false],
  ] as const) {
    const cluster = await newCluster([newStage('dev')]);
    // The first two requests store the beginning and the end.
    cluster.client.failing = { verb: 'patch', codes: [200, 200, ...Array<number>(conflicts).fill(409)] };
    await hydrate(cluster, 'dev');
    assert.equal(cluster.client.failing.codes.length, 0);
    assert.equal(
      cluster.current('dev').metadata.annotations?.[REFRESH_ANNOTATION],
      isRefreshed ? 'normal' : undefined,
    );
    assert.equal(hydrationOf(cluster.current('dev'))?.currentOperation?.phase, 'Hydrated');
  }
});
