/** All of Argo CD in one process, with a cluster in memory and real Git repositories. */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { type TestContext, test } from 'node:test';
import { type Application, ArgoCd, ArgoCdClient, type ArgoCdOptions, createLogger } from '../../src/index.ts';
import { getPath } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import { TestRepository } from '../git/support.ts';
import { until } from '../rpc/support.ts';

const NAMESPACE = 'argocd';
const HOME = 'https://kubernetes.default.svc';

const configMap = (name: string, value: string): string =>
  JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name }, data: { value } });

const applicationFor = (
  repository: TestRepository,
  spec: Partial<Application['spec']> = {},
): Application => ({
  metadata: { name: 'guestbook' },
  spec: {
    project: 'default',
    source: { repoURL: repository.url, path: '.', targetRevision: 'HEAD' },
    destination: { server: HOME, namespace: 'web' },
    syncPolicy: { automated: { prune: true } },
    ...spec,
  },
});

async function startCluster(t: TestContext): Promise<FakeApiServer> {
  const api = await FakeApiServer.start();
  t.after(() => api.close());
  api.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'web' } });
  return api;
}

async function startArgoCd(t: TestContext, api: FakeApiServer, options: ArgoCdOptions = {}): Promise<ArgoCd> {
  const argocd = await ArgoCd.start({ connection: api.connection, install: true, port: 0, ...options });
  t.after(() => argocd.close());
  return argocd;
}

const dataOf = (object: KubernetesObject | undefined): unknown => getPath(object, 'data', 'value');

test('deploys what is in a repository', async (t) => {
  const api = await startCluster(t);
  const repository = new TestRepository();
  repository.commit({ 'config.json': configMap('hello', 'one') });
  const argocd = await startArgoCd(t, api);
  assert.equal(argocd.url, `http://127.0.0.1:${argocd.port}`);
  assert.equal(argocd.metricsPort, undefined);

  const client = argocd.client();
  await client.applications.create({ application: applicationFor(repository) });
  const first = await client.waitForApplication('guestbook', { timeoutMs: 30_000 });
  assert.equal(first.status?.sync?.revision, repository.git('rev-parse', 'HEAD'));
  assert.equal(dataOf(api.get('v1', 'ConfigMap', 'web', 'hello')), 'one');

  const second = repository.commit({ 'config.json': configMap('hello', 'two') });
  await client.applications.get({ name: 'guestbook', refresh: 'normal' });
  await until(
    () => dataOf(api.get('v1', 'ConfigMap', 'web', 'hello')) === 'two',
    'the new commit is deployed',
  );
  const { status } = await client.waitForApplication('guestbook', { timeoutMs: 30_000 });
  assert.equal(status?.sync?.revision, second);
  assert.equal(status?.history?.length, 2);

  await client.applications.delete({ name: 'guestbook', cascade: true });
  await assert.rejects(client.waitForApplication({ name: 'guestbook', project: 'default' }), {
    code: 'NOT_FOUND',
  });
  assert.equal(api.get('v1', 'ConfigMap', 'web', 'hello'), undefined);
});

test('everything of a client can be written as JSON', async (t) => {
  const argocd = await startArgoCd(t, await startCluster(t), { controller: false, applicationSets: false });
  const client = argocd.client();
  const clusters = await client.clusters.list({});
  assert.equal(JSON.parse(JSON.stringify(clusters)).items[0].server, HOME);
});

test('users log in with the first password', async (t) => {
  const api = await startCluster(t);
  const argocd = await startArgoCd(t, api, { controller: false });
  const password = await argocd.initialPassword();
  assert.match(password ?? '', /^[\w-]{16}$/);

  const client = new ArgoCdClient({ server: argocd.url });
  t.after(() => client.close());
  await assert.rejects(client.applications.list({}), { code: 'UNAUTHENTICATED' });
  await assert.rejects(client.login('admin', 'wrong'), { code: 'UNAUTHENTICATED' });
  await client.login('admin', password ?? '');
  assert.deepEqual(
    (await client.projects.list({})).items.map(({ metadata }) => metadata.name),
    ['default'],
  );
  client.logout();
  await assert.rejects(client.applications.list({}), { code: 'UNAUTHENTICATED' });

  api.remove('v1', 'Secret', NAMESPACE, 'argocd-initial-admin-secret');
  assert.equal(await argocd.initialPassword(), undefined);
});

test('without logins', async (t) => {
  const argocd = await startArgoCd(t, await startCluster(t), { controller: false, disableAuth: true });
  const client = new ArgoCdClient({ server: argocd.url });
  t.after(() => client.close());
  assert.equal((await client.projects.list({})).items.length, 1);
  assert.deepEqual((await client.applicationSets.list({})).items, []);
});

test('an ApplicationSet, a webhook and TLS', async (t) => {
  const api = await startCluster(t);
  const repository = new TestRepository();
  repository.commit({ 'config.json': configMap('hello', 'one') });
  const argocd = await startArgoCd(t, api, { tls: true, metricsPort: 0 });
  assert.match(argocd.url, /^https:/);
  const metrics = await fetch(`http://127.0.0.1:${argocd.metricsPort}/metrics`);
  assert.match(await metrics.text(), /^argocd_/m);

  const { metadata: _, spec } = applicationFor(repository);
  const client = argocd.client();
  await client.applicationSets.create({
    applicationset: {
      metadata: { name: 'all' },
      spec: {
        generators: [{ list: { elements: [{ name: 'one' }, { name: 'two' }] } }],
        template: {
          metadata: { name: '{{name}}' },
          spec: { ...spec, destination: { server: HOME, namespace: '{{name}}' } },
        },
      },
    },
  });
  await until(
    () => api.list('argoproj.io/v1alpha1', 'Application').length === 2,
    'there is an application for each element',
  );

  // Nobody knows the certificate, so other clients refuse it.
  const stranger = new ArgoCdClient({ server: argocd.url, attempts: 1 });
  t.after(() => stranger.close());
  await assert.rejects(stranger.version.version({}), { code: 'UNAVAILABLE' });
  const secret = api.get('v1', 'Secret', NAMESPACE, 'argocd-secret');
  const ca = Buffer.from(String(getPath(secret, 'data', 'tls.crt')), 'base64').toString();
  const friend = new ArgoCdClient({ server: argocd.url, tls: { ca, servername: 'localhost' } });
  t.after(() => friend.close());
  assert.match((await friend.version.version({})).Version ?? '', /^v3\./);
});

test('refuses to start without an installation', async (t) => {
  const api = await startCluster(t);
  const start = (): Promise<ArgoCd> => startArgoCd(t, api, { install: false });
  await assert.rejects(start(), { code: 'FAILED_PRECONDITION', message: /kind AppProject is missing/ });
  const argocd = await startArgoCd(t, api);
  await argocd.close();
  await (await start()).close();
  api.remove('v1', 'ConfigMap', NAMESPACE, 'argocd-cm');
  await assert.rejects(start(), { code: 'FAILED_PRECONDITION', message: /argocd-cm is missing/ });
});

test('refuses to start next to another controller', async (t) => {
  const api = await startCluster(t);
  await (await startArgoCd(t, api)).close();
  const other = (replicas: number): KubernetesObject => ({
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: {
      name: 'argocd-application-controller',
      namespace: NAMESPACE,
      labels: {
        'app.kubernetes.io/part-of': 'argocd',
        'app.kubernetes.io/component': 'application-controller',
      },
    },
    spec: { replicas },
  });
  api.put(other(1));
  await assert.rejects(startArgoCd(t, api), {
    code: 'FAILED_PRECONDITION',
    message: /argocd-application-controller already runs in namespace argocd/,
  });
  await (await startArgoCd(t, api, { controller: false })).close();
  api.put(other(0));
  await (await startArgoCd(t, api)).close();
});

test('leaves nothing behind when it cannot start', async (t) => {
  const api = await startCluster(t);
  const settingsFiles = (): string[] =>
    readdirSync(tmpdir()).filter((name) => name.startsWith('argocd-settings-'));
  const before = settingsFiles();
  const busy = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => busy.once('listening', resolve));
  t.after(() => busy.close());
  const { port } = busy.address() as { port: number };
  await assert.rejects(startArgoCd(t, api, { port }), /EADDRINUSE|in use/);
  await assert.rejects(startArgoCd(t, api, { context: 'none', connection: undefined } as object), {
    code: 'CONFIG_INVALID',
  });
  await assert.rejects(startArgoCd(t, api, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  await assert.rejects(startArgoCd(t, api, { signal: AbortSignal.timeout(20) }), { code: 'ABORTED' });
  for (const milliseconds of [60, 150])
    try {
      // A fast computer has started it by then.
      await (await startArgoCd(t, api, { signal: AbortSignal.timeout(milliseconds) })).close();
    } catch (error) {
      assert.equal((error as { code?: string }).code, 'ABORTED');
    }
  await until(() => api.watchCount() === 0, 'nobody watches the cluster');
  assert.deepEqual(settingsFiles(), before);
});

test('ends at once and only once, and a signal does not matter after the start', async (t) => {
  const api = await startCluster(t);
  const lines: string[] = [];
  const logger = createLogger({ level: 'warn', write: (line) => lines.push(line) });
  const stop = new AbortController();
  const argocd = await startArgoCd(t, api, { logger, signal: stop.signal });
  stop.abort();
  const client = argocd.client();
  assert.equal((await client.projects.list({})).items.length, 1);
  const start = performance.now();
  await Promise.all([argocd.close(), argocd.close()]);
  await argocd[Symbol.asyncDispose]();
  assert.ok(performance.now() - start < 2000);
  await until(() => api.watchCount() === 0, 'nobody watches the cluster');
  await assert.rejects(client.projects.list({}), { code: 'ABORTED' });
  assert.deepEqual(
    lines.filter((line) => !/Controller (is running|has stopped)/.test(line)),
    [],
  );
});
