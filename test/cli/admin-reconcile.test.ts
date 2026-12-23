/** `argocd admin app get-reconcile-results --refresh`: comparisons like those of the controller. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import { application, clusterSecret, withArgoCd } from './support/admin-world.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Answers, Failure } from './support/scripted-server.ts';

const REVISION = '3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const IN_CLUSTER = 'https://kubernetes.default.svc';

const settings = (name: string, value: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, namespace: 'default' },
  data: { value },
});
const owned = (object: KubernetesObject, app: string): KubernetesObject => ({
  ...object,
  metadata: {
    ...object.metadata,
    name: object.metadata?.name ?? '',
    annotations: { 'argocd.argoproj.io/tracking-id': `${app}:/ConfigMap:default/${object.metadata?.name}` },
  },
});

const answers: Answers = {
  'RepoServerService/GenerateManifest': (request) => {
    const name = String(request['appName']);
    if (name === 'broken') return new Failure('Unknown', 'cannot render');
    const objects = [settings(`${name}-one`, 'new'), settings(`${name}-two`, 'same')];
    return {
      manifests: objects.map((object) => JSON.stringify(object)),
      revision: REVISION,
      sourceType: 'Directory',
    };
  },
};

const app = (name: string, more: object = {}, status: object = {}): KubernetesObject =>
  application({
    metadata: { name, namespace: 'argocd', labels: { app: name } },
    spec: {
      project: 'default',
      destination: { server: IN_CLUSTER, namespace: 'default' },
      source: { repoURL: 'https://git.example.com/apps.git', path: name },
      ...more,
    },
    status,
  });

const onlyApps =
  (...apps: readonly KubernetesObject[]) =>
  (...[api, address]: Parameters<NonNullable<Case['cluster']>>): void => {
    withArgoCd(...apps, clusterSecret('second', address))(api);
    for (const name of ['guestbook', 'metrics'])
      api.remove('argoproj.io/v1alpha1', 'Application', 'argocd', name);
    api.put(owned(settings('same-one', 'new'), 'same'));
    api.put(owned(settings('same-two', 'same'), 'same'));
    api.put(owned(settings('changed-one', 'old'), 'changed'));
    api.put(owned(settings('changed-extra', 'x'), 'changed'));
  };

const condition = {
  type: 'ComparisonError',
  message: 'from before',
  lastTransitionTime: '2024-03-01T10:20:30Z',
};
const all = onlyApps(
  app('same'),
  app('changed'),
  app('missing', { destination: { name: 'second', namespace: 'default' } }),
  app('old', {}, { conditions: [condition, { ...condition, type: 'SyncError' }] }),
);

/** The controller has its own messages about its work. */
const onlyErrors = (stderr: string): string => stderr.replace(/^.*"level":"(info|warning|error)".*\n/gm, '');

const cases: Record<string, Case> = {};
const add = (args: string, cluster: NonNullable<Case['cluster']>): void => {
  const line = `admin app get-reconcile-results out.yaml --refresh --repo-server {server} ${args}`.trim();
  cases[`${Object.keys(cases).length} ${line}`] = {
    args: line.split(' '),
    cluster,
    answers,
    hasTls: true,
    isAnyOrder: true,
    editLog: onlyErrors,
    outputs: ['out.yaml'],
  };
};
for (const name of ['same', 'changed', 'missing', 'old']) add(`--l app=${name}`, all);
add('--l app=changed --o json', all);
add('--l app=changed --server-side-diff', all);
add('--l app=none', all);
add('', onlyApps(app('broken')));
add('', onlyApps(app('nowhere', { destination: { name: 'nowhere' } })));
add('', onlyApps(app('alone', { project: 'none' })));

compareWithOriginal('admin-reconcile', cases);
