/** The settings store and what is built on it: following changes, writing, the first start, and policies. */
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { verifyPassword } from '../../src/auth/password.ts';
import type { LiveStateSettings } from '../../src/cluster/live-state.ts';
import type {
  ControllerDatabase,
  ControllerSettings,
  ProjectSource,
  ResourcesFilter,
} from '../../src/controller/ports.ts';
import { ArgoError } from '../../src/errors.ts';
import { getAppProject } from '../../src/project/index.ts';
import { Enforcer, ProjectAwareEnforcer } from '../../src/rbac/index.ts';
import { Database, projectContext } from '../../src/settings/database.ts';
import { initializeSettings } from '../../src/settings/initialize.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { configMapData, secretData } from '../../src/settings/objects.ts';
import { followRbacConfig } from '../../src/settings/rbac-config.ts';
import { configMapOf, FakeSource, objectsOf, secretOf, type World } from './fake-source.ts';

const PART_OF = { 'app.kubernetes.io/part-of': 'argocd' };
const CLUSTER = { 'argocd.argoproj.io/secret-type': 'cluster' };

/** Lets watches deliver what they have. */
async function settle(): Promise<void> {
  for (let count = 0; count < 5; count++) await tick();
}

async function withSettings(
  world: World,
  work: (source: FakeSource, settings: SettingsManager) => Promise<void>,
): Promise<void> {
  const source = new FakeSource(objectsOf(world));
  const settings = await SettingsManager.open(source);
  try {
    await work(source, settings);
  } finally {
    await settings.close();
  }
}

/** Without a key for sessions there are no settings of the server. */
const Secret = { 'server.secretkey': 'k' };

const conflict = (): never => {
  throw new ArgoError('CONFLICT', 'the object has been modified');
};

test('the classes fit the interfaces of the controller', () =>
  withSettings({}, async (_, settings) => {
    const database = new Database(settings);
    const forController: ControllerSettings = settings;
    const forCaches: LiveStateSettings = settings;
    const filter: ResourcesFilter = settings.getResourcesFilter();
    const clusters: ControllerDatabase = database;
    const context = projectContext(settings, database, () => undefined);
    const projects: ProjectSource = { getProject: (app) => getAppProject(app, context) };
    assert.ok(forController && forCaches && filter && clusters);
    const app = { metadata: { name: 'a' }, spec: { project: 'x', destination: {} } };
    assert.throws(() => projects.getProject(app), { code: 'NOT_FOUND' });
  }));

test('settings follow the cluster and stay the same object while nothing changes', () =>
  withSettings({ Secret, Data: { 'resource.exclusions': '- kinds: [Pod]\n' } }, async (source, settings) => {
    const filter = settings.getResourcesFilter();
    assert.equal(settings.getResourcesFilter(), filter);
    source.put(configMapOf('argocd-cm', { 'resource.exclusions': '- kinds: [Pod]\n', url: 'https://x' }));
    await settle();
    assert.equal(settings.getSettings().url, 'https://x');
    assert.equal(settings.getResourcesFilter(), filter, 'another key has changed');
    source.put(configMapOf('argocd-cm', {}));
    await settle();
    assert.notEqual(settings.getResourcesFilter(), filter);
    assert.equal(settings.getResourcesFilter().isExcludedResource('', 'Pod', ''), false);
  }));

test('changes are found again after a lost connection', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return withSettings({ Secret, Data: { url: 'https://a' } }, async (source, settings) => {
    source.disconnect();
    source.put(configMapOf('argocd-cm', { url: 'https://b' }));
    source.put(secretOf('c', { server: 'https://c.example.com', name: 'c', config: '{}' }, CLUSTER));
    await settle();
    assert.equal(settings.getSettings().url, 'https://a');
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(settings.getSettings().url, 'https://b');
    assert.deepEqual(new Database(settings).getClusterServersByName('c'), ['https://c.example.com']);
  });
});

test('subscribers get new settings, and nothing for broken or foreign objects', () =>
  withSettings({ Secret }, async (source, settings) => {
    const urls: string[] = [];
    let repositories = 0;
    const stops = [
      settings.subscribe(({ url }) => urls.push(url)),
      settings.onRepoOrClusterChanged(() => repositories++),
    ];
    source.put(configMapOf('argocd-cm', { url: 'https://1' }));
    await settle();
    source.put(secretOf('foreign', { a: 'b' }));
    source.put(secretOf('repo', { url: 'https://git' }, { 'argocd.argoproj.io/secret-type': 'repository' }));
    source.put(secretOf('cluster', { server: 'https://c' }, CLUSTER));
    await settle();
    assert.deepEqual([urls, repositories], [['https://1'], 3]);
    for (const stop of stops) stop();
    source.put(configMapOf('argocd-cm', { url: 'https://2' }));
    await settle();
    assert.deepEqual([urls, repositories], [['https://1'], 3]);
  }));

test('what was written can be read at once, and late events do not bring back old values', () =>
  withSettings({}, async (source, settings) => {
    const { repositories } = new Database(settings);
    await repositories.create({ repo: 'https://git.example.com/a', username: 'u' });
    assert.equal(repositories.get('https://git.example.com/a').username, 'u');
    await repositories.update({ repo: 'https://git.example.com/a', username: 'v' });
    await repositories.delete('https://git.example.com/a');
    assert.equal(repositories.exists('https://git.example.com/a'), false);
    await settle();
    assert.equal(repositories.exists('https://git.example.com/a'), false);
    assert.equal([...source.objects.keys()].filter((key) => key.includes('repo-')).length, 0);
  }));

test('clusters are reported with their ids', () =>
  withSettings(
    {
      Others: { a: { Labels: CLUSTER, Data: { server: 'https://a.example.com', name: 'a', config: '{}' } } },
    },
    async (source, settings) => {
      const database = new Database(settings);
      const events: string[] = [];
      const uid = (name: string) => source.objects.get(`Secret/${name}`)?.metadata?.uid ?? '';
      const stop = database.clusters.watch({
        added: ({ server }) => events.push(`added ${server} ${database.getClusterId(server)}`),
        changed: (before, { server, name }) =>
          events.push(`changed ${before.name} ${name} ${database.getClusterId(server)}`),
        deleted: (server) => events.push(`deleted ${server} ${database.getClusterId(server)}`),
      });
      const local = 'https://kubernetes.default.svc';
      const idOfA = uid('a');
      assert.notEqual(idOfA, '');
      assert.deepEqual(events.splice(0), [`added ${local} `, `added https://a.example.com ${idOfA}`]);

      source.put(secretOf('a', { server: 'https://a.example.com', name: 'A', config: '{}' }, CLUSTER));
      source.put(secretOf('b', { server: 'https://b.example.com', name: 'b', config: '{}' }, CLUSTER));
      source.put(secretOf('local', { server: local, name: 'home', config: '{}' }, CLUSTER));
      await settle();
      assert.deepEqual(events.splice(0), [
        `changed a A ${idOfA}`,
        `added https://b.example.com ${uid('b')}`,
        `changed in-cluster home ${uid('local')}`,
      ]);

      source.remove('Secret', 'local');
      await database.clusters.delete('https://a.example.com/');
      await settle();
      assert.deepEqual(events.splice(0).sort(), [
        'changed home in-cluster ',
        'deleted https://a.example.com ',
      ]);
      assert.equal(database.getClusterId('https://unknown.example.com'), '');
      stop();
      source.remove('Secret', 'b');
      await settle();
      assert.deepEqual(events, []);
    },
  ));

test('an account is changed again after a conflict', () =>
  withSettings({ Data: { 'accounts.alice': 'login' } }, async (source, settings) => {
    let attempts = 0;
    source.beforeWrite = () => {
      if (++attempts > 1) return;
      source.beforeWrite = () => undefined;
      // Somebody else is faster.
      source.put(configMapOf('argocd-cm', { 'accounts.alice': 'login', url: 'https://x' }));
      source.put(secretOf('argocd-secret', { other: 'kept' }, PART_OF));
    };
    let changes = 0;
    await settings.updateAccount('alice', (account) => {
      changes++;
      return { ...account, tokens: [{ id: 't', issuedAt: 5, expiresAt: 0 }] };
    });
    assert.equal(changes, 2);
    assert.deepEqual(settings.getAccount('alice').tokens, [{ id: 't', issuedAt: 5, expiresAt: 0 }]);
    const secret = secretData(source.objects.get('Secret/argocd-secret'));
    assert.deepEqual(Object.fromEntries(secret), {
      other: 'kept',
      'accounts.alice.tokens': '[{"id":"t","iat":5}]',
    });
    assert.equal(configMapData(source.objects.get('ConfigMap/argocd-cm')).get('url'), 'https://x');

    source.beforeWrite = conflict;
    await assert.rejects(
      settings.updateAccount('alice', (account) => ({ ...account, passwordHash: 'x' })),
      { code: 'CONFLICT' },
    );
    await assert.rejects(
      settings.updateAccount('bob', (account) => account),
      {
        code: 'NOT_FOUND',
        message: "account 'bob' does not exist",
      },
    );
  }));

test('the first start creates what is missing, the second one nothing', () =>
  withSettings({}, async (source, settings) => {
    const first = await initializeSettings(settings);
    const secret = secretData(source.objects.get('Secret/argocd-secret'));
    const initial = secretData(source.objects.get('Secret/argocd-initial-admin-secret'));
    const password = initial.get('password') ?? '';
    assert.match(password, /^[A-Za-z0-9-]{16}$/);
    assert.equal(await verifyPassword(password, secret.get('admin.password') ?? ''), true);
    assert.match(secret.get('admin.passwordMtime') ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(first.serverSignature.toString(), secret.get('server.secretkey'));
    const certificate = new X509Certificate(secret.get('tls.crt') ?? '');
    assert.equal(
      certificate.subjectAltName,
      'DNS:localhost, DNS:argocd-server, DNS:argocd-server.argocd, DNS:argocd-server.argocd.svc, DNS:argocd-server.argocd.svc.cluster.local',
    );
    assert.equal(first.certificate?.certificate, secret.get('tls.crt'));

    source.writes.length = 0;
    const second = await initializeSettings(settings);
    assert.deepEqual(source.writes, []);
    assert.deepEqual(second.serverSignature, first.serverSignature);
  }));

test('the first start respects a disabled admin and a server without TLS', () =>
  withSettings({ Data: { 'admin.enabled': 'false' } }, async (source, settings) => {
    await initializeSettings(settings, { insecure: true });
    assert.deepEqual(
      [...secretData(source.objects.get('Secret/argocd-secret')).keys()],
      ['server.secretkey'],
    );
    assert.equal(source.objects.has('Secret/argocd-initial-admin-secret'), false);
  }));

test('policies follow their ConfigMap', async () => {
  const policy = (data: Record<string, string>) => configMapOf('argocd-rbac-cm', data, {});
  const source = new FakeSource([policy({ 'policy.csv': 'p, alice, projects, get, *, allow' })]);
  const enforcer = new Enforcer();
  const projectEnforcer = new ProjectAwareEnforcer(enforcer, () => undefined);
  const stop = new AbortController();
  const errors: string[] = [];
  const log = () => undefined;
  const logger = { debug: log, info: log, warn: log, error: (message: string) => errors.push(message) };
  let following: Promise<void> = Promise.resolve();
  await new Promise<void>((onReady) => {
    const options = { signal: stop.signal, onReady, logger: logger as never };
    following = followRbacConfig(source, { enforcer, projectEnforcer }, options);
  });
  const isAllowed = (user: string) => enforcer.enforce(user, 'projects', 'get', 'x');
  assert.deepEqual([isAllowed('alice'), isAllowed('bob')], [true, false]);
  assert.deepEqual(projectEnforcer.scopes, ['groups']);
  await settle();

  source.put(policy({ 'policy.csv': 'p, bob, projects, get, *, allow', scopes: '[email, groups]' }));
  await settle();
  assert.deepEqual([isAllowed('alice'), isAllowed('bob')], [false, true]);
  assert.deepEqual(projectEnforcer.scopes, ['email', 'groups']);

  source.put(policy({ 'policy.csv': 'p, alice, projects, get, *, allow', scopes: 'a: b' }));
  await settle();
  assert.match(errors.join(), /^error unmarshalling scopes: /);
  assert.deepEqual([isAllowed('alice'), isAllowed('bob')], [false, true], 'the last good policies stay');
  stop.abort();
  await following;
});

test('policies that are broken at the start are an error, missing ones are not', async () => {
  const targets = { enforcer: new Enforcer() };
  const broken = new FakeSource([configMapOf('argocd-rbac-cm', { 'policy.csv': 'x, y' })]);
  await assert.rejects(followRbacConfig(broken, targets, { signal: AbortSignal.timeout(1000) }), {
    message: /^error syncing RBAC policy update: /,
  });
  const stop = new AbortController();
  await followRbacConfig(new FakeSource(), targets, { signal: stop.signal, onReady: () => stop.abort() });
});

test('an aborted start is reported and leaves nothing open', async () => {
  const source = new FakeSource();
  await assert.rejects(SettingsManager.open(source, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  // The API server never answers.
  source.watch = async function* (_kind, _selection, signal) {
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
  };
  const stop = new AbortController();
  const opening = SettingsManager.open(source, { signal: stop.signal });
  stop.abort();
  await assert.rejects(opening, { code: 'ABORTED' });
});
