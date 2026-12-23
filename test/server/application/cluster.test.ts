/**
 * The original and our server next to each other on a real cluster: what a cluster in memory cannot do. Needs
 * `KUBECONFIG_TEST` and an Argo CD with its custom resource definitions, and works in namespaces of its own.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApplicationTree, ResourceDiff } from '../../../src/api/types.ts';
import type { StoredAppState } from '../../../src/cache/index.ts';
import type { ResourceType } from '../../../src/cluster/client.ts';
import { parseJson, stringifyJson } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { RpcClient } from '../../../src/rpc/index.ts';
import { applicationParts } from '../../../src/server/parts.ts';
import {
  clusterClient,
  clusterConnection,
  createNamespace,
  deleteNamespace,
  needsCluster,
} from '../../cluster/support/k3s.ts';
import { configMapOf, secretOf } from '../../settings/fake-source.ts';
import { application, project } from './objects.ts';
import { SIGNATURE, send, startOriginal, startOurs, tokenOf } from './programs.ts';

const HOME = 'aps-argocd';
const TARGET = 'aps-guestbook';

const typeOf = (group: string, version: string, name: string): ResourceType => ({
  group,
  version,
  name,
  namespaced: true,
});
const TYPES: Readonly<Record<string, ResourceType>> = {
  ConfigMap: typeOf('', 'v1', 'configmaps'),
  Secret: typeOf('', 'v1', 'secrets'),
  Service: typeOf('', 'v1', 'services'),
  Deployment: typeOf('apps', 'v1', 'deployments'),
  Application: typeOf('argoproj.io', 'v1alpha1', 'applications'),
  AppProject: typeOf('argoproj.io', 'v1alpha1', 'appprojects'),
};

const target = (apiVersion: string, kind: string, name: string, rest: object): KubernetesObject => ({
  apiVersion,
  kind,
  metadata: { name, namespace: TARGET, labels: { app: name } },
  ...rest,
});
const deployment = (image: string, more: object = {}): KubernetesObject =>
  target('apps/v1', 'Deployment', 'web', {
    spec: {
      replicas: 0,
      selector: { matchLabels: { app: 'web' } },
      template: {
        metadata: { labels: { app: 'web' } },
        spec: {
          containers: [
            { name: 'web', image, imagePullPolicy: 'Never', ports: [{ containerPort: 80 }], ...more },
          ],
        },
      },
    },
  });
const service = (port: number): KubernetesObject =>
  target('v1', 'Service', 'web', { spec: { ports: [{ port }], selector: { app: 'web' } } });
const settings = (data: object): KubernetesObject => target('v1', 'ConfigMap', 'settings', { data });
const password = (text: string): KubernetesObject =>
  target('v1', 'Secret', 'password', { data: { password: Buffer.from(text).toString('base64') } });

const objects = [deployment('example.com/web:1'), service(80), settings({ a: '1', b: '2' }), password('old')];

/** The objects as the controller would list them. */
const tree: ApplicationTree = {
  nodes: objects.map(({ apiVersion = '', kind = '', metadata }) => {
    const [version = '', group = ''] = apiVersion.split('/').reverse();
    const name = metadata?.name ?? '';
    return { group, version, kind, namespace: TARGET, name, uid: `uid-of-${name}` };
  }),
  orphanedNodes: [],
  hosts: [],
};
const prepare = async (state: StoredAppState): Promise<void> => {
  await state.setResourcesTree('guestbook', tree);
  await state.setManagedResources(
    'guestbook',
    tree.nodes?.map(({ group = '', kind = '', namespace = '', name = '' }) => ({
      group,
      kind,
      namespace,
      name,
    })) ?? [],
  );
};

/** Drops what is different for each program and at each time. */
const stable = (value: unknown): unknown =>
  parseJson(
    stringifyJson(value)
      .replace(/20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>')
      .replace(/(resourceVersion\\*":\\*")\d+/g, '$1<version>')
      .replace(/(uid\\*":\\*")[0-9a-f-]{36}/g, '$1<uid>')
      .replace(/(generation\\*":)\d+/g, '$1<generation>'.replace('<generation>', '0'))
      .replace(/argocd-(?:typescript|server)/g, 'argocd'),
  );

/** The original lists actions in random order. */
const sortedActions = (value: unknown): unknown => {
  const { actions } = ((value as { body?: unknown }).body ?? {}) as { actions?: { name: string }[] };
  actions?.sort((a, b) => (a.name < b.name ? -1 : 1));
  return value;
};

test('a real cluster', needsCluster, async (t) => {
  const client = clusterClient();
  t.after(async () => {
    await deleteNamespace(client, HOME);
    await deleteNamespace(client, TARGET);
    await client.close();
  });
  await deleteNamespace(client, HOME);
  await deleteNamespace(client, TARGET);
  await createNamespace(client, HOME);
  await createNamespace(client, TARGET);
  const connection = clusterConnection();
  const put = async (object: KubernetesObject, namespace: string): Promise<void> => {
    const type = TYPES[object.kind ?? ''];
    assert.ok(type);
    await client.create(type, { ...object, metadata: { ...object.metadata, namespace } }, { namespace });
  };
  const partOfArgoCd = { 'app.kubernetes.io/part-of': 'argocd' };
  const cluster = { name: 'real', server: connection.server, config: stringifyJson(connection.config) };
  const home = [
    configMapOf('argocd-cm', { url: 'https://argocd.example.com' }),
    configMapOf('argocd-rbac-cm', {}),
    configMapOf('argocd-ssh-known-hosts-cm', { ssh_known_hosts: '' }),
    configMapOf('argocd-tls-certs-cm', {}),
    configMapOf('argocd-gpg-keys-cm', {}),
    secretOf(
      'argocd-secret',
      {
        'server.secretkey': SIGNATURE,
        'admin.password': 'x',
        'admin.passwordMtime': '2020-01-01T00:00:00Z',
      },
      partOfArgoCd,
    ),
    secretOf('cluster-real', cluster, { 'argocd.argoproj.io/secret-type': 'cluster' }),
    project('default'),
    application('guestbook', {
      spec: {
        destination: { server: connection.server, namespace: TARGET },
        source: { repoURL: 'http://127.0.0.1:1/repo.git', path: '.' },
      },
    }),
  ];
  for (const object of home) await put(object, HOME);
  for (const object of objects) await put(object, TARGET);

  const installation = { prepare, options: { parts: applicationParts({ env: {} }) } };
  const place = { connection, namespace: HOME, kubeconfig: process.env['KUBECONFIG_TEST'] ?? '' };
  const urls = [await startOriginal(t, installation, place), (await startOurs(t, installation, place)).url];

  /** Asks both servers and compares what they say. */
  const compare = async (what: string, ask: (url: string) => Promise<unknown>): Promise<unknown> => {
    const [theirs, ours] = [await ask(urls[0] ?? ''), await ask(urls[1] ?? '')]
      .map(stable)
      .map(sortedActions);
    if (process.env['SHOW_LOG']) t.diagnostic(`${what}: ${stringifyJson(ours).slice(0, 700)}`);
    assert.deepEqual(ours, theirs, what);
    // The same refusal from both would prove nothing.
    assert.doesNotMatch(stringifyJson(ours), /invalid session/);
    return ours;
  };

  const live = async (object: KubernetesObject): Promise<ResourceDiff> => {
    const { apiVersion = '', kind = '', metadata } = object;
    const [, group = ''] = apiVersion.split('/').reverse();
    const type = TYPES[kind];
    assert.ok(type);
    const name = metadata?.name ?? '';
    const found = await client.get(type, name, { namespace: TARGET });
    return { group, kind, name, namespace: TARGET, liveState: stringifyJson(found) };
  };
  const diffs: Readonly<Record<string, readonly [live: KubernetesObject | undefined, target: unknown][]>> = {
    'nothing changes': objects.map((object) => [object, object]),
    'a new image': [[deployment(''), deployment('example.com/web:2', { workingDir: '/data' })]],
    'another port': [[service(0), service(81)]],
    'fewer and more data': [[settings({}), settings({ b: '3', c: '4' })]],
    'a secret': [[password(''), password('new')]],
    'a new object': [[undefined, target('v1', 'ConfigMap', 'more', { data: { a: 'b' } })]],
    'an object that goes': [[settings({}), null]],
    'several objects': [
      [service(0), service(443)],
      [undefined, target('v1', 'Secret', 'more', { stringData: { a: 'b' } })],
      [password(''), password('new')],
    ],
    'an object that the cluster refuses': [[service(0), service(-1)]],
    'a field that nobody knows': [[settings({}), { ...settings({ a: '1' }), unknown: { field: 1 } }]],
    'a field that cannot change': [
      [
        deployment(''),
        target('apps/v1', 'Deployment', 'web', {
          spec: {
            selector: { matchLabels: { app: 'other' } },
            template: {
              metadata: { labels: { app: 'other' } },
              spec: { containers: [{ name: 'a', image: 'b' }] },
            },
          },
        }),
      ],
    ],
    'a kind that nobody knows': [[undefined, target('example.com/v1', 'Unknown', 'x', {})]],
  };
  for (const [name, pairs] of Object.entries(diffs))
    await t.test(`diff: ${name}`, async () => {
      const liveResources: ResourceDiff[] = [];
      for (const [object, wanted] of pairs) {
        const { kind = '', metadata, apiVersion = '' } = (object ?? wanted) as KubernetesObject;
        const [, group = ''] = apiVersion.split('/').reverse();
        const missing = { group, kind, name: metadata?.name ?? '', namespace: TARGET, liveState: 'null' };
        liveResources.push(object === undefined ? missing : await live(object));
      }
      const targetManifests = pairs.map(([, wanted]) => stringifyJson(wanted));
      await compare(name, async (url) => {
        const rpc = new RpcClient({
          address: new URL(url).host,
          tls: false,
          metadata: { token: tokenOf('admin:login') },
        });
        try {
          return await rpc
            .service('application.ApplicationService')
            .serverSideDiff({ appName: 'guestbook', liveResources, targetManifests });
        } catch (error) {
          return String(error);
        } finally {
          await rpc.close();
        }
      });
    });

  const query = (kind: string, name: string, more: Record<string, string> = {}): string =>
    new URLSearchParams({
      resourceName: name,
      namespace: TARGET,
      version: 'v1',
      group: kind === 'Deployment' ? 'apps' : '',
      kind,
      ...more,
    }).toString();
  const root = '/api/v1/applications/guestbook';
  const ask =
    (path: string, method = 'GET', body?: unknown) =>
    async (url: string): Promise<unknown> => {
      const answer = await send(url, {
        as: 'admin:login',
        path,
        method,
        ...(body !== undefined && { body }),
      });
      return { status: answer.status, body: parseJson(answer.body.toString()) };
    };
  await t.test('resources', async () => {
    for (const [kind, name] of [
      ['Deployment', 'web'],
      ['Service', 'web'],
      ['Secret', 'password'],
      ['ConfigMap', 'settings'],
    ] as const) {
      await compare(`${kind}`, ask(`${root}/resource?${query(kind, name)}`));
      await compare(`actions of ${kind}`, ask(`${root}/resource/actions?${query(kind, name)}`));
    }
    await compare('events', ask(`${root}/events`));
  });
  await t.test('changes', async () => {
    const patch = (type: string, text: unknown): ReturnType<typeof ask> =>
      ask(
        `${root}/resource?${query('ConfigMap', 'settings', { patchType: type })}`,
        'POST',
        // A text that holds the patch.
        stringifyJson(stringifyJson(text)),
      );
    await compare('merge patch', patch('application/merge-patch+json', { data: { a: 'changed' } }));
    await compare('JSON patch', patch('application/json-patch+json', [{ op: 'remove', path: '/data/x' }]));
    await compare('strategic patch', patch('application/strategic-merge-patch+json', { data: { b: null } }));
    await compare('refused patch', patch('application/merge-patch+json', { data: { a: { b: 1 } } }));
    const restart = {
      ...{ name: 'guestbook', namespace: TARGET, resourceName: 'web', version: 'v1' },
      ...{ group: 'apps', kind: 'Deployment', action: 'restart' },
    };
    await compare('restart', ask(`${root}/resource/actions/v2`, 'POST', restart));
    await compare(
      'scale',
      ask(`${root}/resource/actions/v2`, 'POST', {
        ...restart,
        action: 'scale',
        resourceActionParameters: [{ name: 'replicas', value: '1' }],
      }),
    );
    const remove = ask(`${root}/resource?${query('ConfigMap', 'settings')}`, 'DELETE');
    const theirs = await remove(urls[0] ?? '');
    // It is deleted in the foreground, which takes a moment.
    const { ConfigMap } = TYPES;
    assert.ok(ConfigMap);
    const isLeft = async (): Promise<boolean> =>
      (await client.list(ConfigMap, { namespace: TARGET })).items.some(
        ({ metadata }) => metadata?.name === 'settings',
      );
    for (let tries = 0; tries < 50 && (await isLeft()); tries++) await sleep(100);
    await put(settings({ a: '1' }), TARGET);
    assert.deepEqual(await remove(urls[1] ?? ''), theirs);
    for (let tries = 0; tries < 50 && (await isLeft()); tries++) await sleep(100);
    await compare('deleted already', remove);
  });
});
