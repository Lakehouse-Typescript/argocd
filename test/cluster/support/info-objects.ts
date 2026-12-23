/** Objects that go beyond the tests of the original, for corners that its tests leave out. */
import type { JsonObject } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';

const pod = (
  name: string,
  spec: JsonObject,
  status: JsonObject,
  metadata: JsonObject = {},
): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name, namespace: 'default', labels: { app: 'guestbook' }, ...metadata },
  spec: { nodeName: 'node-1', ...spec },
  status,
});

const container = (name: string, requests?: JsonObject, extra: JsonObject = {}): JsonObject => ({
  name,
  image: `example.com/${name}:1`,
  ...(requests ? { resources: { requests } } : {}),
  ...extra,
});

const status = (name: string, state: JsonObject, extra: JsonObject = {}): JsonObject => ({
  name,
  image: `example.com/${name}:1`,
  imageID: '',
  ready: false,
  restartCount: 0,
  state,
  ...extra,
});

const running = { running: { startedAt: '2024-01-01T00:00:00Z' } };
const sidecar = { restartPolicy: 'Always' };

const containers = [
  container('web', { cpu: '100m', memory: '64Mi' }),
  container('db', { cpu: '0.57', memory: '1G' }),
];

const pods = [
  pod('requests', { containers }, { phase: 'Running' }),
  pod(
    'init-larger',
    { containers, initContainers: [container('init', { cpu: '2', memory: '1Mi', storage: '1Gi' })] },
    { phase: 'Pending' },
  ),
  pod(
    'sidecars',
    {
      containers,
      initContainers: [
        container('one', { cpu: '300m' }, sidecar),
        container('two', { cpu: '500m', memory: '2G' }),
        container('three', { cpu: '100m' }, sidecar),
      ],
    },
    {
      phase: 'Running',
      initContainerStatuses: [
        status('one', running, { started: true, ready: true, restartCount: 2 }),
        status('two', { terminated: { exitCode: 0, reason: 'Completed' } }, { ready: true }),
        status('three', running, { started: true, ready: false }),
      ],
      containerStatuses: [status('web', running, { ready: true }), status('db', running)],
    },
  ),
  pod(
    'pod-level',
    {
      containers,
      overhead: { cpu: '10m', memory: '1Mi' },
      resources: { requests: { cpu: '3', storage: '1Gi' } },
    },
    { phase: 'Running' },
  ),
  pod(
    'resized',
    { containers },
    {
      phase: 'Running',
      containerStatuses: [
        status('web', running, {
          ready: true,
          allocatedResources: { cpu: '150m', memory: '64Mi' },
          resources: { requests: { cpu: '200m', memory: '32Mi' } },
        }),
      ],
    },
  ),
  pod(
    'infeasible',
    { containers },
    {
      phase: 'Running',
      conditions: [{ type: 'PodResizePending', status: 'True', reason: 'Infeasible' }],
      containerStatuses: [
        status('web', running, { ready: true, allocatedResources: { cpu: '50m' } }),
        status('db', running, { ready: true, resources: { requests: { memory: '5Mi' } } }),
      ],
    },
  ),
  pod(
    'deferred',
    { containers },
    {
      phase: 'Running',
      conditions: [{ type: 'PodResizePending', status: 'True', reason: 'Deferred' }],
      containerStatuses: [status('web', running, { allocatedResources: { cpu: '50m' } })],
    },
  ),
  pod('succeeded', { containers }, { phase: 'Succeeded' }),
  pod('terminating', { containers }, { phase: 'Running' }, { deletionTimestamp: '2024-01-01T00:00:00Z' }),
  pod(
    'deleted-and-done',
    { containers },
    { phase: 'Succeeded' },
    { deletionTimestamp: '2024-01-01T00:00:00Z' },
  ),
  pod(
    'node-lost',
    { containers },
    { phase: 'Running', reason: 'NodeLost' },
    { deletionTimestamp: '2024-01-01T00:00:00Z' },
  ),
  pod('evicted', { containers }, { phase: 'Failed', reason: 'Evicted' }),
  pod(
    'gated',
    { containers, nodeName: '' },
    { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'SchedulingGated' }] },
  ),
  pod(
    'exit-codes',
    { containers },
    {
      phase: 'Running',
      containerStatuses: [
        status('web', { terminated: { exitCode: 3 } }, { restartCount: 4 }),
        status('db', { terminated: { exitCode: 137, signal: 9 } }),
      ],
    },
  ),
  pod(
    'completed-and-running',
    { containers },
    {
      phase: 'Running',
      containerStatuses: [
        status('web', { terminated: { exitCode: 0, reason: 'Completed' } }),
        status('db', running, { ready: true }),
      ],
    },
  ),
  pod(
    'init-signal',
    { containers, initContainers: [container('init')] },
    {
      phase: 'Pending',
      initContainerStatuses: [
        status('init', { terminated: { exitCode: 137, signal: 9 } }, { restartCount: 1 }),
      ],
    },
  ),
  pod(
    'initialized-but-failed',
    { containers, initContainers: [container('init')] },
    {
      phase: 'Pending',
      conditions: [{ type: 'Initialized', status: 'True' }],
      initContainerStatuses: [status('init', { waiting: { reason: 'ImagePullBackOff' } })],
      containerStatuses: [status('web', { waiting: { reason: 'PodInitializing' } })],
    },
  ),
];

const ingress = (
  name: string,
  version: string,
  spec: JsonObject,
  extra: JsonObject = {},
): KubernetesObject => ({
  apiVersion: version,
  kind: 'Ingress',
  metadata: { name, namespace: 'default', ...((extra.metadata as JsonObject | undefined) ?? {}) },
  spec,
  status: extra.status ?? {},
});

const path = (value: string, service: string): JsonObject => ({
  path: value,
  pathType: 'Prefix',
  backend: { service: { name: service, port: { number: 80 } } },
});
const rule = (host: string | undefined, ...paths: JsonObject[]): JsonObject => ({
  ...(host === undefined ? {} : { host }),
  http: { paths },
});

const ingresses = [
  ingress('no-address', 'networking.k8s.io/v1', { rules: [rule(undefined, path('/', 'web'))] }),
  ingress(
    'second-address',
    'networking.k8s.io/v1',
    { rules: [rule('', path('/*', 'web'), path('/api', 'api'), path('/', 'web'))] },
    { status: { loadBalancer: { ingress: [{ ip: '192.0.2.1' }, { hostname: 'lb.example.com' }] } } },
  ),
  ingress('tls-of-other-host', 'networking.k8s.io/v1', {
    tls: [{ hosts: ['other.example.com', 'web.example.com'] }],
    rules: [rule('web.example.com', path('/', 'web')), rule('www.example.com', path('/x', 'web'))],
  }),
  ingress('resource-backend', 'networking.k8s.io/v1', {
    rules: [rule('web.example.com', { path: '/', backend: { resource: { kind: 'Bucket', name: 'files' } } })],
  }),
  ingress(
    'links-and-defaults',
    'networking.k8s.io/v1',
    { rules: [rule('web.example.com', path('/', 'web')), { host: 'no-paths.example.com' }] },
    {
      metadata: {
        annotations: {
          'link.argocd.argoproj.io/one': 'Docs|https://example.com/docs|more',
          'link.argocd.argoproj.io/two': 'javascript:alert(1)',
          'link.argocd.argoproj.io/three': 'Empty|',
          'argocd.argoproj.io/ignore-default-links': 'maybe',
        },
      },
    },
  ),
];

const others: KubernetesObject[] = [
  {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: 'headless', namespace: 'default' },
    spec: { type: 'ClusterIP', clusterIP: 'None' },
    status: { loadBalancer: { ingress: [{ ip: '192.0.2.1' }] } },
  },
  {
    apiVersion: 'networking.istio.io/v1beta1',
    kind: 'ServiceEntry',
    metadata: { name: 'no-selector', annotations: { 'link.argocd.argoproj.io/one': 'https://example.com' } },
    spec: { hosts: ['example.com'] },
  },
  {
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'Gateway',
    metadata: { name: 'gateway', namespace: 'default' },
    spec: {
      listeners: [
        { name: 'any', port: 80, protocol: 'HTTP', hostname: '*' },
        { name: 'tls', port: 8443, protocol: 'TLS', hostname: 'web.example.com' },
        { name: 'no-port', protocol: 'HTTP', hostname: 'www.example.com' },
      ],
    },
    status: {
      addresses: [
        { value: '192.0.2.1' },
        { type: 'Hostname', value: 'lb.example.com' },
        { type: 'Other', value: 'ignored' },
        { type: 'IPAddress', value: '' },
      ],
    },
  },
  {
    apiVersion: 'apps/v1',
    kind: 'ControllerRevision',
    metadata: { name: 'web-1', namespace: 'default' },
    revision: 7,
  },
  ...['3', '0', '+4', 'x', '-1'].map((revision) => ({
    apiVersion: 'apps/v1',
    kind: 'ReplicaSet',
    metadata: { name: `web-${revision}`, annotations: { 'deployment.kubernetes.io/revision': revision } },
  })),
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Rollout',
    metadata: { name: 'web', annotations: { 'rollout.argoproj.io/revision': '12' } },
  },
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: {
      name: 'guestbook',
      annotations: { 'argocd.argoproj.io/managed-by-url': 'https://argocd.example.com' },
      labels: { 'my-label': 'value' },
    },
  },
  {
    apiVersion: 'v1',
    kind: 'Node',
    metadata: { name: 'node-1', labels: { zone: 'a' } },
    status: {
      capacity: { cpu: '4', memory: '16384256Ki', pods: '110', 'ephemeral-storage': '100Gi' },
      nodeInfo: { architecture: 'arm64', operatingSystem: 'linux', kubeletVersion: 'v1.37.4' },
    },
  },
];

/** All of them. */
export const extraObjects: readonly KubernetesObject[] = [...pods, ...ingresses, ...others];
