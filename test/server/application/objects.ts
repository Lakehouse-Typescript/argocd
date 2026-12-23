/** Applications and what belongs to them, for the tests. */
import type { ApplicationTree, ResourceDiff } from '../../../src/api/types.ts';
import type { StoredAppState } from '../../../src/cache/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import type { FakeApiServer } from '../../cluster/support/fake-api-server.ts';
import { TestRepository } from '../../git/support.ts';

/** A repository with a guestbook in `guestbook`, another one in `other`, and broken manifests in `broken`. */
export function guestbookRepository(): TestRepository {
  const repository = new TestRepository();
  const service = (name: string): string =>
    `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  ports:\n    - port: 80\n`;
  repository.commit({ 'guestbook/service.yaml': service('web') }, 'Add the guestbook');
  repository.git('tag', 'v1.0.0');
  repository.commit(
    {
      'guestbook/service.yaml': service('website'),
      'other/service.yaml': service('other'),
      'broken/service.yaml': 'a: [',
    },
    'Rename the service\n\nIt is a website now.',
  );
  return repository;
}

/** The rules of the users in the tests: `admin` may do everything, `bob` nothing. */
export const accounts: Record<string, string> = {
  'accounts.alice': 'login, apiKey',
  'accounts.bob': 'login',
};
/** Passwords for {@link accounts}, without which they cannot be used. */
export const passwords: Record<string, string> = Object.fromEntries(
  ['alice', 'bob'].flatMap((name) => [
    [`accounts.${name}.password`, '$2b$04$vlalcoPC4EoWBmE.9y/SZ.3Wi9AMWVWGC2K87OKtiEORN76GZHVXy'],
    [`accounts.${name}.passwordMtime`, '2021-01-01T00:00:00Z'],
  ]),
);

/** An application that deploys a guestbook to the namespace `guestbook`. */
export const application = (
  name: string,
  { metadata = {}, spec = {}, status }: { metadata?: object; spec?: object; status?: object } = {},
): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name, ...metadata },
  spec: {
    project: 'default',
    destination: { server: '<cluster>', namespace: 'guestbook' },
    source: { repoURL: '<repo>', path: 'guestbook', targetRevision: 'HEAD' },
    ...spec,
  },
  ...(status && { status }),
});

/** A project that allows everything. */
export const project = (name: string, spec: object = {}): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name },
  spec: {
    sourceRepos: ['*'],
    destinations: [{ server: '*', namespace: '*' }],
    clusterResourceWhitelist: [{ group: '*', kind: '*' }],
    ...spec,
  },
});

/** Does what the controller does for a refresh, without comparing anything. */
export function finishRefreshes(cluster: FakeApiServer): void {
  for (const object of cluster.list('argoproj.io/v1alpha1', 'Application')) {
    const { 'argocd.argoproj.io/refresh': refresh, ...annotations } = object.metadata?.annotations ?? {};
    if (refresh !== undefined) cluster.put({ ...object, metadata: { ...object.metadata, annotations } });
  }
}

const UIDS = '00000000-0000-4000-8000-0000000000';

/** An object in the namespace `guestbook` with a fixed id. */
const inGuestbook = (
  number: string,
  apiVersion: string,
  kind: string,
  name: string,
  rest: KubernetesObject = {},
): KubernetesObject => ({
  apiVersion,
  kind,
  ...rest,
  metadata: { name, namespace: 'guestbook', uid: `${UIDS}${number}`, ...rest.metadata },
});

/** What the application `guestbook` has in the cluster. */
export const guestbookObjects: readonly KubernetesObject[] = [
  inGuestbook('01', 'apps/v1', 'Deployment', 'web', {
    metadata: {
      annotations: { 'argocd.argoproj.io/tracking-id': 'guestbook:apps/Deployment:guestbook/web' },
    },
    spec: { replicas: 1, template: { spec: { containers: [{ name: 'web', image: 'example.com/web:1' }] } } },
    status: { replicas: 1 },
  }),
  inGuestbook('02', 'apps/v1', 'ReplicaSet', 'web-1', { spec: { replicas: 1 } }),
  inGuestbook('03', 'v1', 'Pod', 'web-1-a', { status: { phase: 'Running' } }),
  inGuestbook('04', 'v1', 'Pod', 'web-1-b', { status: { phase: 'Running' } }),
  inGuestbook('05', 'v1', 'Service', 'web', { spec: { ports: [{ port: 80 }] } }),
  inGuestbook('06', 'v1', 'Secret', 'web', {
    metadata: {
      annotations: {
        'kubectl.kubernetes.io/last-applied-configuration':
          '{"apiVersion":"v1","kind":"Secret","metadata":{"name":"web"},"data":{"password":"c2VjcmV0"}}',
        hidden: 'very secret',
      },
    },
    data: { password: 'c2VjcmV0' },
  }),
  inGuestbook('07', 'batch/v1', 'CronJob', 'cleanup', {
    spec: {
      schedule: '* * * * *',
      jobTemplate: {
        spec: { template: { spec: { containers: [{ name: 'c', image: 'example.com/c:1' }] } } },
      },
    },
  }),
  inGuestbook('08', 'v1', 'ConfigMap', 'someone-elses', { data: { a: 'b' } }),
  {
    ...inGuestbook('09', 'v1', 'Event', 'web-event', {
      reason: 'Started',
      message: 'It runs',
      type: 'Normal',
    }),
    involvedObject: { kind: 'Pod', name: 'web-1-a', namespace: 'guestbook', uid: `${UIDS}03` },
    firstTimestamp: '2024-01-01T00:00:00Z',
    lastTimestamp: '2024-01-01T00:00:00Z',
    count: 1,
  } as KubernetesObject,
];

const node = (number: string, group: string, kind: string, name: string, more: object = {}) => ({
  ...(group && { group }),
  version: 'v1',
  kind,
  namespace: 'guestbook',
  name,
  uid: `${UIDS}${number}`,
  resourceVersion: '1',
  createdAt: '2024-01-01T00:00:00Z',
  ...more,
});
const parent = (group: string, kind: string, name: string) => ({
  parentRefs: [{ group, kind, namespace: 'guestbook', name }],
});

/** The tree of the application `guestbook`. */
export const guestbookTree: ApplicationTree = {
  nodes: [
    node('01', 'apps', 'Deployment', 'web', { health: { status: 'Healthy' } }),
    node('02', 'apps', 'ReplicaSet', 'web-1', parent('apps', 'Deployment', 'web')),
    node('03', '', 'Pod', 'web-1-a', {
      ...parent('apps', 'ReplicaSet', 'web-1'),
      images: ['example.com/web:1'],
    }),
    node('04', '', 'Pod', 'web-1-b', parent('apps', 'ReplicaSet', 'web-1')),
    node('05', '', 'Service', 'web'),
    node('06', '', 'Secret', 'web'),
    node('07', 'batch', 'CronJob', 'cleanup'),
    node('10', '', 'ConfigMap', 'gone'),
  ],
  orphanedNodes: [node('08', '', 'ConfigMap', 'someone-elses')],
  hosts: [],
};

const diffOf = (group: string, kind: string, name: string, state: object | null): ResourceDiff => {
  const text = JSON.stringify(state);
  return {
    group,
    kind,
    namespace: 'guestbook',
    name,
    liveState: text,
    normalizedLiveState: text,
    predictedLiveState: text,
    targetState: text,
    modified: false,
  };
};

/** The managed resources of the application `guestbook`. */
export const guestbookResources: readonly ResourceDiff[] = [
  diffOf('apps', 'Deployment', 'web', {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'web', namespace: 'guestbook' },
  }),
  diffOf('', 'Service', 'web', {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: 'web', namespace: 'guestbook' },
  }),
  diffOf('', 'Secret', 'web', {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'web', namespace: 'guestbook' },
    data: { password: '++++++++' },
  }),
  diffOf('batch', 'CronJob', 'cleanup', null),
];

/** Fills the cache for the application `guestbook`. */
export async function prepareGuestbook(state: StoredAppState): Promise<void> {
  await state.setManagedResources('guestbook', guestbookResources);
  await state.setResourcesTree('guestbook', guestbookTree);
}

/** Forgets the operations that were requested, except for the application `running`. */
export function finishOperations(cluster: FakeApiServer): void {
  finishRefreshes(cluster);
  for (const { operation, ...object } of cluster.list('argoproj.io/v1alpha1', 'Application'))
    if (operation !== undefined && object.metadata?.name !== 'running') cluster.put(object);
}
