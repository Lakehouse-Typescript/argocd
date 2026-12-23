/**
 * Runs the controller of the original and ours in a real cluster, each in a namespace of its own, and expects that they
 * do the same with the same ApplicationSets. Needs `KUBECONFIG_TEST` and the programs in `/opt/oracle/bin`.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, createWriteStream, mkdirSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationSetController, WebhookHandler, WebhookServer } from '../../src/applicationset/index.ts';
import type { KubeClient } from '../../src/cluster/client.ts';
import { getArray, getObject, isObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { type KubernetesObject, nameOf } from '../../src/kube/types.ts';
import { createLogger } from '../../src/log.ts';
import { MetricsServer } from '../../src/metrics/server.ts';
import { RepoServer } from '../../src/repo/index.ts';
import { withRpcErrors } from '../../src/rpc/index.ts';
import { kubeObjectSource } from '../../src/settings/kube-source.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { formatTimestamp } from '../../src/settings/time.ts';
import { clusterClient, needsCluster } from '../cluster/support/k3s.ts';
import { gitHandler, serve, TestRepository, temporaryDirectory } from '../git/support.ts';
import { cluster, project, secret, template } from './scenarios.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const NAMESPACES = ['appset-original', 'appset-ours'] as const;

const core = (name: string) => ({ group: '', version: 'v1', name });
const argo = (name: string) => ({ group: 'argoproj.io', version: 'v1alpha1', name });
const APPS = argo('applications');
const SETS = argo('applicationsets');
const REFRESH = 'argocd.argoproj.io/refresh';

const isGone = (error: unknown): void => {
  if (!(error instanceof Error && 'code' in error && error.code === 'NOT_FOUND')) throw error;
};

/** A running controller. */
interface Running {
  webhookPort: number;
  metricsPort: number;
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return typeof address === 'object' && address ? address.port : 0;
}

async function untilOpen(port: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const socket = connect(port, '127.0.0.1');
    const isOpen = await once(socket, 'connect').then(
      () => true,
      () => false,
    );
    socket.destroy();
    if (isOpen) return;
    await sleep(100);
  }
  throw new Error(`nothing listens on port ${port}`);
}

/** Starts Redis, the repo server and the ApplicationSet controller of the original. */
async function startOriginal(namespace: string, directory: string): Promise<Running> {
  const home = join(directory, 'original');
  mkdirSync(home);
  const ports = await Promise.all(Array.from({ length: 6 }, freePort));
  const [redis = 0, repo = 0, repoMetrics = 0, metricsPort = 0, probe = 0, webhookPort = 0] = ports;
  const children: ChildProcess[] = [];
  const start = (name: string, command: string, args: string[]): void => {
    const child = spawn(command, args, {
      cwd: home,
      env: {
        PATH: `/opt/oracle/bin:${process.env['PATH']}`,
        ARGOCD_BINARY_NAME: name,
        KUBECONFIG: process.env['KUBECONFIG'],
        HOME: home,
        TMPDIR: home,
        ARGOCD_GPG_ENABLED: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = createWriteStream(join(directory, `${name}.log`));
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    children.push(child);
  };
  const close = async (): Promise<void> => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exit;
      clearTimeout(timer);
    }
  };
  try {
    start('redis', 'redis-server', ['--port', String(redis), '--save', '', '--appendonly', 'no']);
    start('argocd-repo-server', ORIGINAL, [
      ...['--redis', `127.0.0.1:${redis}`, '--port', String(repo), '--metrics-port', String(repoMetrics)],
      ...['--disable-tls', '--client-ca-path', ''],
    ]);
    await Promise.all([redis, repo].map(untilOpen));
    start('argocd-applicationset-controller', ORIGINAL, [
      ...['--namespace', namespace, '--argocd-repo-server', `127.0.0.1:${repo}`, '--repo-server-plaintext'],
      ...['--metrics-addr', `127.0.0.1:${metricsPort}`, '--probe-addr', `127.0.0.1:${probe}`],
      ...['--webhook-addr', `127.0.0.1:${webhookPort}`, '--enable-progressive-syncs'],
      ...['--metrics-applicationset-labels', 'team', '--loglevel', 'debug', '--logformat', 'text'],
    ]);
    await Promise.all([webhookPort, metricsPort].map(untilOpen));
  } catch (error) {
    await close();
    throw error;
  }
  return { webhookPort, metricsPort, close };
}

/** Starts our controller. */
async function startOurs(kube: KubeClient, namespace: string, directory: string): Promise<Running> {
  const log = createWriteStream(join(directory, 'ours.log'));
  const logger = createLogger({ level: 'debug', write: (line) => log.write(`${line}\n`) });
  const settings = await SettingsManager.open(kubeObjectSource(kube, namespace));
  const repositories = await RepoServer.start({ logger });
  const controller = new ApplicationSetController({
    kube,
    settings,
    // The original talks to its repo server over gRPC, which shows in its errors.
    repositories: withRpcErrors(repositories),
    progressiveSyncs: true,
    metricsLabels: ['team'],
    env: {},
    logger,
  });
  const handler = new WebhookHandler({ controller, settings, logger });
  const webhooks = await WebhookServer.start({ handler, port: 0, host: '127.0.0.1', logger });
  const metrics = await MetricsServer.start({ registry: controller.metrics, port: 0, host: '127.0.0.1' });
  const stop = new AbortController();
  const running = controller.run(stop.signal);
  return {
    webhookPort: webhooks.port,
    metricsPort: metrics.port,
    close: async () => {
      await webhooks.close();
      await handler.close();
      stop.abort();
      await running;
      await metrics.close();
      await repositories.close();
      await settings.close();
      log.end();
    },
  };
}

const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

/** What both controllers should have made alike: without times, ids and the name of the namespace. */
function comparable(object: KubernetesObject, namespace: string): unknown {
  const {
    creationTimestamp: _,
    resourceVersion,
    generation,
    uid,
    managedFields,
    ...metadata
  } = object.metadata ?? {};
  const owners = (metadata.ownerReferences ?? []).map(({ uid: _uid, ...owner }) => owner);
  const rest = { ...object, metadata: { ...metadata, ownerReferences: owners } };
  return parseJson(stringifyJson(rest).replaceAll(namespace, 'NAMESPACE').replace(TIME, 'TIME'));
}

const list = (...elements: object[]): object => ({ list: { elements } });
const named = (...names: string[]): object => list(...names.map((name) => ({ name })));

/** An Application template for a real API server. */
const app = (name: string, spec: object = {}, metadata: object = {}): object =>
  template(name, spec, metadata);

const set = (name: string, spec: object, metadata: object = {}): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'ApplicationSet',
  metadata: { name, ...metadata },
  spec,
});

const ROLLING = {
  type: 'RollingSync',
  rollingSync: {
    steps: [
      { matchExpressions: [{ key: 'env', operator: 'In', values: ['dev'] }] },
      { matchExpressions: [{ key: 'env', operator: 'In', values: ['prod'] }], maxUpdate: '50%' },
    ],
  },
};

const rollout = (name: string, names: string[], strategy: object): KubernetesObject =>
  set(name, {
    strategy,
    generators: [list(...names.map((app) => ({ name: `${name}-${app}`, env: app.replace(/\d$/, '') })))],
    template: app('{{name}}', {}, { labels: { env: '{{env}}' } }),
  });

const applicationSets = (repo: string): KubernetesObject[] => [
  set(
    'list',
    {
      generators: [named('list-a', 'list-b', 'list-c')],
      template: app(
        '{{name}}',
        { syncPolicy: { automated: { prune: true }, syncOptions: ['CreateNamespace=true'] } },
        { labels: { team: '{{name}}' }, annotations: { note: 'app {{name}} — ü' } },
      ),
      preservedFields: { annotations: ['kept'], labels: ['kept'] },
    },
    { labels: { team: 'web' }, annotations: { note: 'x' } },
  ),
  set('clusters', {
    goTemplate: true,
    goTemplateOptions: ['missingkey=error'],
    generators: [
      {
        clusters: {
          selector: { matchLabels: { env: 'prod' } },
          values: { revision: 'v{{ index .metadata.labels "env" }}' },
        },
      },
    ],
    template: app('clusters-{{.nameNormalized}}', {
      destination: { name: '{{.name}}', namespace: 'guestbook' },
      source: { repoURL: repo, path: 'apps/one', targetRevision: '{{.values.revision}}' },
    }),
  }),
  set('directories', {
    goTemplate: true,
    generators: [
      {
        matrix: {
          generators: [
            {
              git: {
                repoURL: repo,
                revision: 'HEAD',
                directories: [{ path: 'apps/*' }, { path: 'apps/two', exclude: true }],
              },
            },
            list({ env: 'dev' }, { env: 'prod' }),
          ],
        },
      },
    ],
    template: app('{{ .path.basename }}-{{ .env }}', {
      source: { repoURL: repo, path: '{{ .path.path }}', targetRevision: 'HEAD' },
    }),
    templatePatch:
      '{{- if eq .env "prod" }}\nspec:\n  source:\n    kustomize:\n      images: [guestbook:{{ .path.basename }}]\n{{- end }}\n',
  }),
  set('files', {
    generators: [
      {
        merge: {
          mergeKeys: ['cluster.name'],
          generators: [
            { git: { repoURL: repo, revision: 'HEAD', files: [{ path: 'config/**/config.json' }] } },
            list({ 'cluster.name': 'east', replicas: '5' }),
          ],
        },
      },
    ],
    template: app('files-{{cluster.name}}', {
      source: {
        repoURL: repo,
        path: 'apps/one',
        helm: { parameters: [{ name: 'replicas', value: '{{replicas}}' }] },
      },
    }),
  }),
  set('ignores', {
    generators: [named('ignores-a')],
    ignoreApplicationDifferences: [{ jsonPointers: ['/spec/source/targetRevision'] }],
    template: app('{{name}}'),
  }),
  set('create-only', {
    syncPolicy: { applicationsSync: 'create-only', preserveResourcesOnDeletion: true },
    generators: [named('create-only-a', 'create-only-b')],
    template: app('{{name}}'),
  }),
  rollout('rolling', ['dev1', 'dev2', 'prod1', 'prod2'], ROLLING),
  rollout('reverse', ['dev1', 'prod1'], { ...ROLLING, deletionOrder: 'Reverse' }),
  set('missing-key', {
    goTemplate: true,
    goTemplateOptions: ['missingkey=error'],
    generators: [named('a')],
    template: app('missing-key-{{.other}}'),
  }),
  set('duplicate', { generators: [named('duplicate', 'duplicate')], template: app('{{name}}') }),
  set('forbidden', {
    generators: [named('forbidden')],
    template: app('{{name}}', { project: 'limited' }),
  }),
  set('no-project', {
    generators: [named('no-project-a', 'no-project-b')],
    template: app('{{name}}', { project: 'missing' }),
  }),
  set('no-cluster', {
    generators: [named('no-cluster')],
    template: app('{{name}}', { destination: { name: 'missing', namespace: 'x' } }),
  }),
  set('no-generator', { generators: [{}], template: app('x') }),
  set('no-revision', {
    generators: [{ git: { repoURL: repo, revision: 'missing', directories: [{ path: '*' }] } }],
    template: app('{{path.basename}}'),
  }),
  set('no-plugin', {
    generators: [{ plugin: { configMapRef: { name: 'missing' } } }],
    template: app('{{name}}'),
  }),
  set('bad-name', { generators: [named('Bad_Name')], template: app('{{name}}') }),
];

type State = 'new' | 'running' | 'healthy';

/** What the application controller would write. */
function reported(state: State): object {
  // A sync must have begun later than its Application was chosen, in whole seconds.
  const soon = formatTimestamp(new Date(Date.now() + 2000));
  const phase = state === 'running' ? 'Running' : 'Succeeded';
  return {
    status: {
      sync: { status: state === 'new' ? 'OutOfSync' : 'Synced', revision: 'a'.repeat(40) },
      health: { status: { new: 'Missing', running: 'Progressing', healthy: 'Healthy' }[state] },
      reconciledAt: soon,
      ...(state !== 'new' && { operationState: { phase, startedAt: soon, operation: {} } }),
    },
  };
}

const directory = temporaryDirectory();
const repository = new TestRepository(join(directory, 'repos', 'guestbook'));
const repo = `${await serve(gitHandler(join(directory, 'repos')))}/guestbook/.git`;

describe('in a real cluster', needsCluster, () => {
  const kube = needsCluster.skip ? undefined : clusterClient();
  const running: Running[] = [];

  const client = (): KubeClient => {
    assert.ok(kube);
    return kube;
  };

  const everywhere = async (work: (namespace: string) => Promise<unknown>): Promise<void> => {
    await Promise.all(NAMESPACES.map(work));
  };

  const create = (object: KubernetesObject): Promise<void> =>
    everywhere((namespace) => {
      const [group = '', version = ''] =
        object.apiVersion === 'v1' ? ['', 'v1'] : 'argoproj.io/v1alpha1'.split('/');
      const name = `${object.kind?.toLowerCase()}s`;
      const metadata = { ...object.metadata, namespace };
      return client().create({ group, version, name }, { ...object, metadata }, { namespace });
    });

  const patch = (type: typeof APPS, name: string, change: object): Promise<void> =>
    everywhere((namespace) => client().patch(type, name, 'merge', change, { namespace }));

  const dump = async (namespace: string): Promise<unknown[]> => {
    const lists = await Promise.all([SETS, APPS].map((type) => client().list(type, { namespace })));
    return lists
      .flatMap(({ items }) => items)
      .map((object) => comparable(object, namespace))
      .sort((a, b) => (stringifyJson(a) < stringifyJson(b) ? -1 : 1));
  };

  /** Ends deletions like the application controller, which does not run here. */
  const finishDeletions = (types = [APPS]): Promise<void> =>
    everywhere(async (namespace) => {
      for (const type of types)
        for (const { metadata } of (await client().list(type, { namespace })).items)
          if (metadata?.name && metadata.deletionTimestamp && metadata.finalizers)
            await client()
              .patch(type, metadata.name, 'merge', { metadata: { finalizers: null } }, { namespace })
              .catch(isGone);
    });

  /** Looks at Applications again when a controller asks for it. */
  const refresh = (): Promise<void> =>
    everywhere(async (namespace) => {
      for (const app of (await client().list(APPS, { namespace })).items)
        if (app.metadata?.annotations?.[REFRESH] && getObject(app, 'status')?.['reconciledAt']) {
          const metadata = { annotations: { [REFRESH]: null } };
          const status = { reconciledAt: formatTimestamp(new Date()) };
          await client().patch(APPS, nameOf(app), 'merge', { metadata, status }, { namespace });
        }
    });

  /** Waits until both controllers have come to the same result, and `isReached` accepts it. */
  const compare = async (isReached: (objects: KubernetesObject[]) => boolean): Promise<void> => {
    let same = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      await sleep(300);
      await finishDeletions();
      await refresh();
      const [original = [], ours = []] = await Promise.all(NAMESPACES.map(dump));
      const isSame = stringifyJson(original) === stringifyJson(ours) && isReached(ours as KubernetesObject[]);
      same = isSame ? same + 1 : 0;
      if (same === 4) return;
    }
    const [original, ours] = await Promise.all(NAMESPACES.map(dump));
    assert.deepEqual(ours, original);
    assert.fail(`never reached: ${isReached}`);
  };

  const has = (objects: KubernetesObject[], ...names: string[]): boolean =>
    names.every((name) => objects.some((object) => nameOf(object) === name));

  const statusesOf = (objects: KubernetesObject[], name: string): string =>
    getArray(
      objects.find((object) => object['kind'] !== 'Application' && nameOf(object) === name),
      'status',
      'applicationStatus',
    )
      .map((status) => String(isObject(status) ? status['status'] : ''))
      .join(' ');

  const removeNamespaces = async (): Promise<void> => {
    await everywhere((namespace) => client().delete(core('namespaces'), namespace).catch(isGone));
    for (let areThere = true; areThere; ) {
      await finishDeletions([SETS, APPS]);
      await sleep(300);
      const { items } = await client().list(core('namespaces'));
      areThere = items.some((item) => NAMESPACES.some((name) => name === nameOf(item)));
    }
  };

  before(async () => {
    repository.commit({
      'apps/one/x.yaml': 'a: 1\n',
      'apps/two/x.yaml': 'a: 1\n',
      'apps/three/x.yaml': 'a: 1\n',
      'config/east/config.json': '{"cluster":{"name":"east"},"replicas":2}',
      'config/west/config.json': '{"cluster":{"name":"west"},"replicas":3}',
    });
    await removeNamespaces();
    await everywhere((name) =>
      client().create(core('namespaces'), { apiVersion: 'v1', kind: 'Namespace', metadata: { name } }),
    );
    const labels = { 'app.kubernetes.io/part-of': 'argocd' };
    await create({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'argocd-cm', labels } });
    const signature = { 'server.secretkey': 'x', 'webhook.github.secret': '' };
    await create(secret('argocd-secret', signature, { labels }));
    await create(project('default'));
    await create(project('limited', { sourceRepos: ['https://git.example.com/other.git'] }));
    await create(cluster('east', 'https://east.example.com', { labels: { env: 'prod' } }));
    await create(cluster('West 1', 'https://west.example.com', { labels: { env: 'prod' } }));
    await create(cluster('test', 'https://test.example.com', { labels: { env: 'test' } }));
    const [original, ours] = NAMESPACES;
    running.push(await startOriginal(original, directory));
    running.push(await startOurs(client(), ours, directory));
  });

  after(async () => {
    for (const { close } of running) await close();
    const logs = process.env['KEEP_LOGS'];
    if (logs) cpSync(directory, logs, { recursive: true });
    if (kube) {
      await removeNamespaces();
      kube.close();
    }
  });

  test('creates Applications and reports problems', async () => {
    for (const object of applicationSets(repo)) await create(object);
    await compare(
      (objects) =>
        has(objects, 'list-a', 'clusters-east', 'one-dev', 'three-prod', 'files-west', 'rolling-prod2') &&
        objects.filter((object) => getArray(object, 'status', 'conditions').length > 0).length ===
          applicationSets(repo).length,
    );
    // Both controllers would try this one again and again without a pause.
    await everywhere((namespace) => client().delete(SETS, 'bad-name', { namespace }));
  });

  test('reacts to changes', async () => {
    await patch(SETS, 'list', {
      metadata: { labels: { team: 'db' } },
      spec: { generators: [named('list-b', 'list-c', 'list-d')] },
    });
    await patch(APPS, 'list-b', {
      metadata: { annotations: { kept: 'x', other: 'x' }, labels: { kept: 'x', team: 'other' } },
      spec: { source: { path: 'other' } },
    });
    await patch(APPS, 'ignores-a', { spec: { source: { targetRevision: 'other', path: 'other' } } });
    await patch(APPS, 'create-only-a', { spec: { source: { path: 'other' } } });
    await patch(SETS, 'create-only', { spec: { generators: [named('create-only-b')] } });
    await everywhere((namespace) => client().delete(APPS, 'clusters-east', { namespace }));
    await create(cluster('north', 'https://north.example.com', { labels: { env: 'prod' } }));
    await patch(argo('appprojects'), 'limited', { spec: { sourceRepos: ['*'] } });
    await patch(SETS, 'forbidden', { metadata: { annotations: { changed: 'x' } } });
    await compare(
      (objects) =>
        has(objects, 'list-d', 'clusters-north', 'clusters-east', 'forbidden', 'create-only-a') &&
        !has(objects, 'list-a'),
    );
  });

  test('refreshes after a webhook', async () => {
    repository.commit({ 'apps/four/x.yaml': 'a: 1\n' });
    const body = stringifyJson({
      ref: 'refs/heads/master',
      repository: { html_url: repo.replace(/\.git$/, ''), default_branch: 'master' },
    });
    const answers = await Promise.all(
      running.map(async ({ webhookPort }) => {
        const url = `http://127.0.0.1:${webhookPort}/api/webhook`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'X-GitHub-Event': 'push' },
          body,
        });
        return [response.status, await response.text()];
      }),
    );
    assert.deepEqual(answers[1], answers[0]);
    await compare((objects) => has(objects, 'four-dev', 'four-prod'));
  });

  test('rolls out in steps', async () => {
    // One by one, so that both controllers see the same changes together.
    const report = async (state: State, name: string, expected?: string): Promise<void> => {
      await patch(APPS, `rolling-${name}`, reported(state));
      await compare((objects) => expected === undefined || statusesOf(objects, 'rolling') === expected);
    };
    await report('new', 'prod1');
    await report('new', 'prod2');
    await report('new', 'dev1');
    await report('new', 'dev2', 'Pending Pending Waiting Waiting');
    await report('running', 'dev1', 'Progressing Pending Waiting Waiting');
    await report('running', 'dev2', 'Progressing Progressing Waiting Waiting');
    await report('healthy', 'dev1', 'Healthy Progressing Waiting Waiting');
    await report('healthy', 'dev2', 'Healthy Healthy Pending Waiting');
    await report('healthy', 'prod1', 'Healthy Healthy Healthy Pending');
    await report('healthy', 'prod2', 'Healthy Healthy Healthy Healthy');
  });

  test('has the same metrics', async () => {
    const [original = [], ours = []] = await Promise.all(
      running.map(async ({ metricsPort }, index) => {
        const text = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
        return (
          text
            .replaceAll(NAMESPACES[index] ?? '', 'NAMESPACE')
            // Counts all looks at Applications that wait for their sync, so it depends on time.
            .replace(/^(argocd_appset_progressive_sync_syncs_triggered_total\{.*\}) \d+$/gm, '$1 N')
            .split('\n')
            .filter((line) => /^(# \w+ )?argocd_appset/.test(line) && !/_(bucket|sum|count)[{ ]/.test(line))
            .sort()
        );
      }),
    );
    assert.ok(original.length > 20);
    assert.deepEqual(ours, original);
  });

  test('deletes', async () => {
    for (const name of ['list', 'create-only', 'reverse'])
      await everywhere((namespace) => client().delete(SETS, name, { namespace }));
    await compare(
      (objects) => !['create-only-a', 'list-b', 'reverse-dev1'].some((name) => has(objects, name)),
    );
  });

  test('has written the same events', async () => {
    const [original = [], ours = []] = await Promise.all(
      NAMESPACES.map(async (namespace) => {
        const { items } = await client().list(core('events'), { namespace });
        const texts = items
          .filter((event) => getObject(event, 'involvedObject')?.['kind'] === 'ApplicationSet')
          .map(({ reason, message, type, source, involvedObject }) => {
            const { uid: _, resourceVersion, ...subject } = involvedObject as Record<string, unknown>;
            return stringifyJson({ reason, message, type, source, subject }).replaceAll(
              namespace,
              'NAMESPACE',
            );
          });
        return [...new Set(texts)].sort();
      }),
    );
    assert.ok(original.length > 10);
    assert.deepEqual(ours, original);
  });
});
