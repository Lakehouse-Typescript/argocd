/** Writes for the comparison with the original. Objects live in the namespace `NAMESPACE`. */
import type { JsonObject } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import type { ApplyOptions } from '../../../src/sync/types.ts';

/** One write. */
export interface Step extends Partial<ApplyOptions> {
  op: 'apply' | 'create' | 'createObject' | 'replace' | 'update';
  object: KubernetesObject;
  /** Our message where it says more than the original's. */
  ourMessage?: string;
}

/** Writes that build on each other. */
export interface Scenario {
  name: string;
  steps: Step[];
}

type Options = Omit<Step, 'op' | 'object'>;
const step =
  (op: Step['op']) =>
  (object: KubernetesObject, options: Options = {}): Step => ({ op, object, ...options });
const apply = step('apply');
const create = step('create');
const createObject = step('createObject');
const replace = step('replace');
const update = step('update');

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

const object = (
  apiVersion: string,
  kind: string,
  name: string | undefined,
  rest: JsonObject = {},
  metadata: JsonObject = {},
): KubernetesObject => ({
  apiVersion,
  kind,
  metadata: { ...(name === undefined ? {} : { name }), namespace: 'NAMESPACE', ...metadata },
  ...rest,
});

const configMap = (name: string | undefined, data: JsonObject, metadata?: JsonObject): KubernetesObject =>
  object('v1', 'ConfigMap', name, { data }, metadata);

const deployment = (
  name: string,
  { container = {}, pod = {}, spec = {}, metadata = {} }: Record<string, JsonObject> = {},
): KubernetesObject =>
  object(
    'apps/v1',
    'Deployment',
    name,
    {
      spec: {
        replicas: 0,
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name } },
          spec: { containers: [{ name: 'web', image: 'nginx:1', ...container }], ...pod },
        },
        ...spec,
      },
    },
    metadata,
  );

const service = (name: string, spec: JsonObject): KubernetesObject =>
  object('v1', 'Service', name, { spec: { selector: { app: name }, ...spec } });

const rule = (verbs: string[], rest: JsonObject = {}): JsonObject => ({
  apiGroups: [''],
  resources: ['pods'],
  verbs,
  ...rest,
});
const RBAC = 'rbac.authorization.k8s.io';
const definition = (columns: unknown[], spec: JsonObject = {}, metadata: JsonObject = {}): KubernetesObject =>
  object(
    'apiextensions.k8s.io/v1',
    'CustomResourceDefinition',
    'things.NAMESPACE.example.com',
    {
      spec: {
        group: 'NAMESPACE.example.com',
        names: { plural: 'things', singular: 'thing', kind: 'Thing', listKind: 'ThingList' },
        scope: 'Namespaced',
        versions: [
          {
            name: 'v1',
            served: true,
            storage: true,
            schema: { openAPIV3Schema: { type: 'object' } },
            additionalPrinterColumns: columns,
          },
        ],
        ...spec,
      },
    },
    { namespace: undefined, ...metadata },
  );
const apiService = (spec: JsonObject, metadata: JsonObject = {}): KubernetesObject =>
  object(
    'apiregistration.k8s.io/v1',
    'APIService',
    'v1.NAMESPACE.example.com',
    {
      spec: {
        group: 'NAMESPACE.example.com',
        version: 'v1',
        groupPriorityMinimum: 10,
        versionPriority: 10,
        ...spec,
      },
    },
    { namespace: undefined, ...metadata },
  );
const clusterRole = (name: string, rules: unknown[]): KubernetesObject =>
  object(`${RBAC}/v1`, 'ClusterRole', name, { rules });
/** Harmless, and its value cannot be changed. */
const priorityClass = (name: string, value: number, metadata?: JsonObject): KubernetesObject =>
  object('scheduling.k8s.io/v1', 'PriorityClass', name, { value }, metadata);
const role = (name: string, rules: unknown[], metadata?: JsonObject): KubernetesObject =>
  object(`${RBAC}/v1`, 'Role', name, { rules }, metadata);
const binding = (
  name: string,
  roleName: string,
  subjects: string[],
  metadata?: JsonObject,
): KubernetesObject =>
  object(
    `${RBAC}/v1`,
    'RoleBinding',
    name,
    {
      roleRef: { apiGroup: RBAC, kind: 'Role', name: roleName },
      subjects: subjects.map((subject) => ({
        kind: 'ServiceAccount',
        name: subject,
        namespace: 'NAMESPACE',
      })),
    },
    metadata,
  );

/** All comparisons. */
export const scenarios: Scenario[] = [
  {
    name: 'applies a config map again and again',
    steps: [
      apply(configMap('basic', { a: '1', b: '1' })),
      apply(configMap('basic', { a: '1', b: '1' })),
      apply(configMap('basic', { a: '2', c: '<&>' })),
      apply(configMap('basic', { a: '2', c: '<&>' }), { dryRun: 'client' }),
      apply(configMap('basic', { a: '3' }), { dryRun: 'client' }),
      apply(configMap('basic', { a: '3' }), { dryRun: 'server' }),
      apply(configMap('basic', { a: null })),
      apply(configMap('basic', { a: 1 })),
      apply({ ...configMap('basic', {}), other: 1 }, { validate: true }),
      apply(configMap('basic', { a: '1' }, { labels: { x: 'y' }, annotations: { note: 'z' } })),
      apply(configMap('basic', { a: '1' }, { labels: {}, annotations: { [LAST_APPLIED]: 'old' } })),
    ],
  },
  {
    name: 'creates with nulls and dry runs',
    steps: [
      apply(configMap('nulls', { a: '1', b: null }), { dryRun: 'client' }),
      apply(configMap('nulls', { a: '1', b: null }), { dryRun: 'server' }),
      apply(configMap('nulls', { a: '1', b: null })),
      apply(configMap('nulls', { a: '1', b: null })),
      apply(configMap('nulls', { a: null, b: '2' }, { resourceVersion: '1' })),
      apply(configMap('fresh', { a: '1' }, { resourceVersion: '1' })),
    ],
  },
  {
    name: 'refuses names and kinds',
    steps: [
      apply(object('example.com/v1', 'Missing', 'x')),
      apply(object('apps/v1', 'Missing', 'x'), { validate: true }),
      apply(object('apps/v1', 'Missing', 'x'), { serverSide: true }),
      create(object('example.com/v1', 'Missing', 'x')),
      replace(object('example.com/v1', 'Missing', 'x')),
      update(object('example.com/v1', 'Missing', 'x')),
      apply(configMap(undefined, {}, { generateName: 'x-' })),
      apply(configMap(undefined, {})),
      apply(configMap(undefined, {}), { serverSide: true }),
      apply(configMap('UPPER', {})),
      apply(configMap('a', {}, { namespace: 'NAMESPACE-missing' })),
      apply(configMap('a', {}, { namespace: 'NAMESPACE-missing' }), { serverSide: true }),
      apply(configMap('a', {}, { namespace: 'NAMESPACE-missing' }), { dryRun: 'client' }),
      apply(configMap('a', {}, { namespace: '' })),
      apply(configMap('a', {}, { namespace: '' }), {
        serverSide: true,
        // The original sends the request and reports "the server could not find the requested resource".
        ourMessage: 'an empty namespace may not be set when a resource name is provided',
      }),
      replace(configMap('a', {}, { namespace: '' })),
      replace(configMap(undefined, {})),
    ],
  },
  {
    name: 'merges the lists of a deployment',
    steps: [
      apply(deployment('web', { container: { ports: [{ containerPort: 80 }, { containerPort: 81 }] } })),
      apply(deployment('web', { container: { ports: [{ containerPort: 80 }, { containerPort: 81 }] } })),
      apply(deployment('web', { container: { image: 'nginx:2', ports: [{ containerPort: 81 }] } })),
      apply(deployment('web', { container: { env: [{ name: 'A', value: '1' }] } })),
      apply(deployment('web', { container: { env: [{ name: 'B' }, { name: 'A', value: '2' }] } })),
      apply(deployment('web', { pod: { containers: [{ name: 'other', image: 'x' }] } })),
      apply(deployment('web', { pod: { volumes: [{ name: 'v', emptyDir: {} }] } })),
      apply(deployment('web', { pod: { volumes: [{ name: 'v', hostPath: { path: '/x' } }] } })),
      apply(deployment('web', { spec: { strategy: { type: 'Recreate' } } })),
      apply(deployment('web', { spec: { strategy: { type: 'RollingUpdate' } } })),
      apply(deployment('web', { container: { resources: { limits: { cpu: '1000m', memory: '1024Mi' } } } })),
      apply(deployment('web', { container: { image: 5 } })),
      apply(deployment('web', { container: { ports: [{ containerPort: '80' }] } })),
      apply(deployment('web', { container: { image: '' } })),
      apply(deployment('web', { spec: { selector: { matchLabels: { app: 'x' } } } })),
    ],
  },
  {
    // Kubectl knows these kinds only from what the server says about them.
    name: 'merges the lists of definitions and API services',
    steps: [
      apply(apiService({ caBundle: null })),
      apply(apiService({ caBundle: null })),
      apply(apiService({ service: null }), { dryRun: 'client' }),
      apply(apiService({ versionPriority: 20 }, { finalizers: ['example.com/a'] })),
      apply(apiService({ versionPriority: 20 }, { finalizers: ['example.com/b'] })),
      apply(apiService({}, { labels: { a: 'b' } })),
      apply(apiService({ unknown: { a: 1 } })),
      apply(definition([{ name: 'A', type: 'string', jsonPath: '.a' }])),
      apply(definition([{ name: 'A', type: 'string', jsonPath: '.a' }], { conversion: null })),
      apply(definition([{ name: 'B', type: 'string', jsonPath: '.b' }]), { dryRun: 'client' }),
      apply(definition([{ name: 'B', type: 'string', jsonPath: '.b' }], { preserveUnknownFields: false })),
      apply(definition([], {}, { finalizers: ['example.com/a'] })),
      apply(definition([], {}, { finalizers: ['example.com/b'], annotations: { a: 'b' } })),
      apply(definition([], {}, { annotations: { a: null } })),
      apply(definition([], { unknown: { a: 1 } })),
    ],
  },
  {
    name: 'fails when a repeated apply has an unknown object',
    steps: [
      apply(deployment('unknown', { spec: { unknown: { a: 1 } } })),
      apply(deployment('unknown', { spec: { unknown: { a: 1 } } })),
      apply(deployment('unknown', { spec: { unknown: { a: 2 } } }), { validate: true }),
      apply(deployment('unknown', { spec: { unknown: ['a'] } })),
      apply(deployment('unknown', { spec: { unknown: 'text' } })),
    ],
  },
  {
    name: 'forces changes that need a new object',
    steps: [
      apply(configMap('immutable', { a: '1' })),
      apply({ ...configMap('immutable', { a: '1' }), immutable: true }),
      apply({ ...configMap('immutable', { a: '2' }), immutable: true }),
      apply({ ...configMap('immutable', { a: '2' }), immutable: true }, { force: true, dryRun: 'client' }),
      apply({ ...configMap('immutable', { a: '2' }), immutable: true }, { force: true, dryRun: 'server' }),
      apply({ ...configMap('immutable', { a: '2' }), immutable: true }, { force: true }),
      apply(configMap('immutable', { a: 3 }), { force: true }),
      apply(configMap('kept', { a: '1' }, { finalizers: ['example.com/keep'] })),
      apply(configMap('kept', { a: 1 }, { finalizers: ['example.com/keep'] }), { force: true }),
      apply(configMap('kept', { a: '4' }, { finalizers: ['example.com/keep'] })),
      apply(configMap('kept', { a: '4' }), { serverSide: true }),
      apply(configMap('kept', { a: '4' })),
    ],
  },
  {
    name: 'changes services',
    steps: [
      apply(service('svc', { ports: [{ port: 80 }] })),
      apply(
        service('svc', {
          ports: [
            { port: 80, targetPort: 8080 },
            { port: 81, name: 'b' },
          ],
        }),
      ),
      apply(
        service('svc', {
          ports: [
            { port: 80, name: 'a', targetPort: 'http' },
            { port: 81, name: 'b' },
          ],
        }),
      ),
      apply(service('svc', { ports: [{ port: 81, name: 'b', protocol: 'UDP' }], type: 'NodePort' })),
      replace(service('svc', { ports: [{ port: 90 }] })),
    ],
  },
  {
    name: 'applies on the server side',
    steps: [
      apply(deployment('ssa'), { serverSide: true }),
      apply(deployment('ssa'), { serverSide: true }),
      apply(deployment('ssa', { container: { image: 'nginx:2' } }), { serverSide: true, dryRun: 'server' }),
      apply(deployment('ssa', { container: { image: 'nginx:2' } }), { serverSide: true, force: true }),
      apply(deployment('ssa', { container: { image: 'nginx:3' } }), { serverSide: true, manager: 'other' }),
      apply(deployment('ssa', { container: { image: 'nginx:4' } }), { serverSide: true }),
      apply(deployment('ssa'), { serverSide: true, dryRun: 'client' }),
      apply(deployment('ssa', { container: { unknown: 1 } }), { serverSide: true, validate: true }),
      apply(deployment('ssa', { spec: { selector: { matchLabels: { app: 'x' } } } }), { serverSide: true }),
    ],
  },
  {
    name: 'moves fields from client-side to server-side apply',
    steps: [
      apply(deployment('moved', { container: { env: [{ name: 'A', value: '1' }] } })),
      apply(configMap('moved', { a: '1', b: '1' })),
      apply(configMap('moved', { a: '1' }), { serverSide: true, dryRun: 'server' }),
      apply(configMap('moved', { a: '1' }), { serverSide: true }),
      apply(configMap('moved', { a: '1' }), { serverSide: true }),
      apply(deployment('moved'), { serverSide: true }),
      apply(configMap('moved-from-two', { a: '1', b: '1' }), { manager: 'first' }),
      apply(configMap('moved-from-two', { a: '1', b: '1' }), { manager: 'second' }),
      apply(configMap('moved-from-two', { a: '1', b: '2', c: '3' }), { manager: 'second' }),
      apply(configMap('moved-from-two', { a: '1' }), { serverSide: true }),
      apply(configMap('moved', { a: '2' })),
    ],
  },
  {
    // A sync gives all objects a namespace.
    name: 'takes the namespace out of objects of the cluster',
    steps: [
      apply(priorityClass('NAMESPACE-low', 1)),
      apply(priorityClass('NAMESPACE-low', 1)),
      apply(priorityClass('NAMESPACE-low', 1, { labels: { a: 'b' } })),
      apply(priorityClass('NAMESPACE-low', 2)),
      apply(priorityClass('NAMESPACE-low', 2), { force: true }),
      create(priorityClass('NAMESPACE-new', 3)),
      replace(priorityClass('NAMESPACE-new', 3, { labels: { a: 'b' } })),
      apply(priorityClass('NAMESPACE-server', 4), { serverSide: true }),
      apply(clusterRole('NAMESPACE-reader', [rule(['get'])])),
      apply(clusterRole('NAMESPACE-reader', [rule(['get'])])),
      apply(clusterRole('NAMESPACE-reader', [rule(['get', 'list'])])),
    ],
  },
  {
    name: 'reconciles roles',
    steps: [
      apply(role('reader', [rule(['get'])]), { dryRun: 'client' }),
      apply(role('reader', [rule(['get'])]), { dryRun: 'server' }),
      apply(role('reader', [rule(['get'])])),
      apply(role('reader', [rule(['get'])])),
      apply(role('reader', [rule(['get', 'list'])])),
      apply(role('reader', [rule(['get', 'list', 'watch'])]), { dryRun: 'client' }),
      apply(role('reader', [rule(['get', 'list', 'watch'])]), { dryRun: 'server' }),
      apply(role('reader', [rule(['list'])], { labels: { a: 'b' } })),
      apply(role('reader', [rule(['list'])], { labels: {}, annotations: {} })),
      apply(role('reader', [rule(['*'], { resources: ['*/scale'] })])),
      apply(role('reader', [rule(['get'], { resources: ['deployments/scale'], resourceNames: ['a', 'b'] })])),
      apply(role('reader', [])),
      apply({ ...role('reader', []), rules: undefined }),
      apply({ ...role('reader', []), unknown: 1 }),
      apply(
        role('locked', [rule(['get'])], {
          annotations: { [`${RBAC.replace('.k8s', '.kubernetes')}/autoupdate`]: 'false' },
        }),
      ),
      apply(role('locked', [rule(['get', 'list'])])),
      apply(role('reader', [rule(['get'])], { namespace: 'NAMESPACE-missing' })),
      apply(role('ssa-role', [rule(['get'])]), { serverSide: true }),
      apply(role('created', [rule(['get'], { verbs: 'get' })]), {
        // The original names the field.
        ourMessage:
          'error running kubectl auth reconcile: unable to decode "manifest": the object does not have the fields of a Role',
      }),
      apply(role('created', [rule([])])),
    ],
  },
  {
    name: 'reconciles bindings',
    steps: [
      apply(binding('readers', 'reader', ['one'])),
      apply(binding('readers', 'reader', ['one'])),
      apply(binding('readers', 'reader', ['one', 'two', 'two'])),
      apply(binding('readers', 'reader', ['two'])),
      apply(binding('readers', 'writer', ['two'])),
      apply(binding('readers', 'other', ['two']), { dryRun: 'client' }),
      apply(binding('readers', 'other', ['two']), { dryRun: 'server' }),
      apply({ ...binding('readers', 'writer', []), subjects: [{ kind: 'User', name: 'someone' }] }),
      apply({ ...binding('readers', 'writer', []), subjects: [{ kind: 'User', name: 'someone' }] }),
      apply({ ...binding('readers', 'writer', []), roleRef: { kind: 'Role', name: 'writer' } }),
      apply({ ...binding('readers', 'writer', []), subjects: undefined }),
      apply(
        binding('locked', 'reader', ['one'], {
          annotations: { 'rbac.authorization.kubernetes.io/autoupdate': 'false' },
        }),
      ),
      apply(binding('locked', 'writer', ['one'])),
    ],
  },
  {
    name: 'creates',
    steps: [
      create(configMap('created', { a: '1' }), { validate: true }),
      create(configMap('created', { a: '1' }), { validate: true }),
      create(configMap('checked', { a: '1' }), { dryRun: 'client' }),
      create(configMap('checked', { a: '1' }), { dryRun: 'server' }),
      create({ ...configMap('checked', {}), unknown: 1 }, { validate: true }),
      create({ ...configMap('checked', {}), unknown: 1 }),
      create(configMap('a', {}, { namespace: 'NAMESPACE-missing' })),
      create(configMap(undefined, {}, { generateName: 'generated-' })),
      create(configMap(undefined, {}, { generateName: 'generated-' }), { dryRun: 'client' }),
      create(configMap(undefined, {})),
      create(configMap('annotated', { a: '1' }, { annotations: { [LAST_APPLIED]: '{}' } })),
      create(configMap('versioned', { a: '1' }, { resourceVersion: '1' })),
      create(configMap('defaulted', {}, { namespace: '' }), { dryRun: 'server' }),
      create(role('plain', [rule(['get'])])),
    ],
  },
  {
    name: 'creates objects as they are',
    steps: [
      createObject(configMap('hook', { a: '1' }, { annotations: { [LAST_APPLIED]: '{}' } })),
      createObject(configMap('hook', { a: '2' })),
      createObject(configMap(undefined, {}, { generateName: 'generated-' })),
      createObject(configMap(undefined, {})),
      createObject({ ...configMap('unknown', { a: '1' }), unknown: 1 }),
      createObject(configMap('wrong', { a: 1 })),
      createObject(configMap('versioned-hook', {}, { resourceVersion: '1' })),
      createObject(configMap('a', {}, { namespace: 'NAMESPACE-missing' })),
      createObject(object('example.com/v1', 'Unknown', 'a')),
      createObject(object('v1', 'Namespace', 'NAMESPACE', {}, { namespace: undefined })),
    ],
  },
  {
    name: 'replaces',
    steps: [
      create(configMap('replaced', { a: '1' })),
      replace(configMap('replaced', { b: '1' })),
      replace(configMap('missing', { a: '1' })),
      replace(configMap('replaced', { a: '2' }), { dryRun: 'client' }),
      replace(configMap('replaced', { a: '2' }), { dryRun: 'server' }),
      replace(configMap('replaced', { a: '2' }), { force: true }),
      replace(configMap('replaced', { a: '3' }), { force: true, dryRun: 'client' }),
      replace(configMap('replaced', { a: '3' }), { force: true, dryRun: 'server' }),
      replace(configMap('missing', { a: '3' }), { force: true }),
      replace(configMap('replaced', { a: '3' }, { resourceVersion: '1' })),
      replace({ ...configMap('replaced', { a: '4' }), unknown: 1 }),
      replace(configMap('replaced', { a: 4 })),
      replace(configMap('replaced', { a: 4 }), { force: true }),
      replace(configMap(undefined, {}, { generateName: 'x' })),
      replace(configMap('replaced', { a: '5' })),
      apply(configMap('reapplied', { a: '1' })),
      replace(configMap('reapplied', { a: '2' }, { annotations: { [LAST_APPLIED]: '{}' } })),
      replace(configMap('reapplied', { a: '2' })),
      apply(configMap('reapplied', { b: '2' })),
      update(configMap('reapplied', { c: '2' })),
      update(configMap('reapplied', { c: '3' }), { dryRun: 'client' }),
      update(configMap('reapplied', { c: '3' }, { resourceVersion: '1' })),
      update(configMap('missing', { c: '3' })),
    ],
  },
];
