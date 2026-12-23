/** The resources of the application `guestbook` in the cluster, as the scripted server tells them. */
import { type Answers, Failure } from './scripted-server.ts';
import { answers } from './world.ts';

const CREATED = '2024-03-01T10:20:30Z';

type Fields = Readonly<Record<string, unknown>>;

const metadata = (name: string, namespace = 'guestbook') => ({
  name,
  namespace,
  uid: `uid-${name}`,
  resourceVersion: '1',
  creationTimestamp: CREATED,
  managedFields: [
    {
      manager: 'argocd-controller',
      operation: 'Update',
      fieldsType: 'FieldsV1',
      fieldsV1: { 'f:spec': { 'f:replicas': {} } },
    },
  ],
});

const deployment = (replicas: number): Fields => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { ...metadata('guestbook-ui'), labels: { 'app.kubernetes.io/instance': 'guestbook' } },
  spec: {
    replicas,
    template: {
      spec: {
        containers: [{ name: 'web', image: 'example.com/guestbook:v1', ports: [{ containerPort: 80 }] }],
      },
    },
  },
  status: { readyReplicas: 1 },
});
const service: Fields = {
  apiVersion: 'v1',
  kind: 'Service',
  metadata: metadata('guestbook-ui'),
  spec: { ports: [{ port: 80 }, { port: 443 }], type: 'ClusterIP' },
};
const settings: Fields = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: metadata('old-settings'),
  data: { 'a.b': 'x', big: '1' },
};
const pod = (name: string): Fields => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { ...metadata(name), annotations: { empty: '', lines: 'a\n  b\n\nc', yes: 'no' } },
  spec: {
    containers: [
      { name: 'web', args: ['-c', 'one\ntwo\n'], env: [], resources: {} },
      { name: 'proxy', ports: [{ containerPort: 80 }] },
    ],
  },
});

const LIVE: Readonly<Record<string, Fields>> = {
  'Deployment/guestbook-ui': deployment(2),
  'Service/guestbook-ui': service,
  'ConfigMap/old-settings': settings,
  'Pod/web-1': pod('web-1'),
  'Pod/web-2': pod('web-2'),
};

const reference = (group: string, kind: string, name: string) => ({
  group,
  version: 'v1',
  kind,
  namespace: 'guestbook',
  name,
  uid: `uid-${kind}-${name}`,
});

const node = (group: string, kind: string, name: string, more: Fields = {}) => ({
  ...reference(group, kind, name),
  resourceVersion: '1',
  createdAt: CREATED,
  ...more,
});

/** All resources below the application, with one tree of three levels. */
export const resourceTree = {
  nodes: [
    node('', 'Service', 'guestbook-ui', { health: { status: 'Healthy' } }),
    node('', 'EndpointSlice', 'guestbook-ui-x', {
      parentRefs: [reference('', 'Service', 'guestbook-ui')],
    }),
    node('apps', 'Deployment', 'guestbook-ui', {
      health: { status: 'Progressing', message: 'Waiting for rollout to finish: 1 of 2 updated' },
    }),
    node('apps', 'ReplicaSet', 'web', {
      parentRefs: [reference('apps', 'Deployment', 'guestbook-ui')],
      health: { status: 'Healthy' },
    }),
    ...['web-1', 'web-2'].map((name) =>
      node('', 'Pod', name, {
        parentRefs: [reference('apps', 'ReplicaSet', 'web')],
        health: { status: name === 'web-1' ? 'Healthy' : 'Degraded', message: 'image cannot be pulled' },
        info: [{ name: 'Status Reason', value: name === 'web-1' ? 'Running' : 'ErrImagePull' }],
      }),
    ),
    node('', 'ConfigMap', 'old-settings'),
  ],
  orphanedNodes: [
    node('', 'Secret', 'left-over'),
    node('batch', 'Job', 'once', { health: { status: 'Suspended' } }),
  ],
};

const json = JSON.stringify;

const managed = (group: string, kind: string, name: string, live: Fields | null, target: Fields | null) => ({
  group,
  kind,
  namespace: 'guestbook',
  name,
  liveState: json(live),
  targetState: json(target),
  normalizedLiveState: json(live),
  predictedLiveState: json(target === null ? live : { ...live, ...target }),
  modified: json(live) !== json(target),
});

const bare = (object: Fields): Fields => {
  const { status, metadata: full, ...rest } = object as Fields & { metadata: Fields; status?: unknown };
  return { ...rest, metadata: { name: full['name'], namespace: full['namespace'] } };
};

const managedResources = [
  managed('', 'Service', 'guestbook-ui', service, bare(service)),
  managed('apps', 'Deployment', 'guestbook-ui', deployment(2), bare(deployment(3))),
  managed('', 'ConfigMap', 'old-settings', settings, null),
  managed('', 'ConfigMap', 'new-settings', null, bare({ ...settings, metadata: metadata('new-settings') })),
  { ...managed('batch', 'Job', 'migrate', null, bare(pod('migrate'))), hook: true },
];

const ACTIONS: Readonly<Record<string, readonly object[]>> = {
  Deployment: [{ name: 'restart', disabled: false }, { name: 'pause', disabled: true }, { name: 'resume' }],
  Service: [],
};

const logLines = ['one', 'two\tthree', '', '{"level":"info"}'].map((content, index) => ({
  content,
  timeStamp: CREATED,
  timeStampStr: CREATED,
  podName: `web-${(index % 2) + 1}`,
  last: false,
}));

/** {@link answers} together with those about resources. */
export const liveAnswers: Answers = {
  ...answers,
  'ApplicationService/ResourceTree': resourceTree,
  'ApplicationService/ManagedResources': { items: managedResources },
  'ApplicationService/GetResource': ({ kind, resourceName }) => {
    const live = LIVE[`${kind}/${resourceName}`];
    return live === undefined
      ? new Failure('NotFound', `${kind} ${resourceName} not found as part of application`)
      : { manifest: json(live) };
  },
  'ApplicationService/PatchResource': { manifest: json(deployment(4)) },
  'ApplicationService/DeleteResource': {},
  'ApplicationService/ListResourceActions': ({ kind }) => ({ actions: ACTIONS[String(kind)] ?? [] }),
  'ApplicationService/RunResourceActionV2': {},
  'ApplicationService/GetManifests': ({ revision }) => ({
    manifests: [json(bare(service)), json(bare(deployment(3)))],
    revision: revision || '3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c2b1a0',
  }),
  'ApplicationService/PodLogs': [...logLines, { content: '', last: true }],
};
