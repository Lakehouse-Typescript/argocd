/** `argocd admin settings`. The cases include those of settings_test.go and settings_rbac_test.go of the original. */
import { stringifyYaml } from '../../src/yaml/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { configMap, withArgoCd } from './support/admin-world.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (line: string | string[], more: Partial<Case> = {}): void => {
  const args = typeof line === 'string' ? line.split(' ') : line;
  cases[`${Object.keys(cases).length} admin settings ${args.join(' ')}`] = {
    args: ['admin', 'settings', ...args],
    ...more,
  };
};

/** The settings are read in another way, so there are other messages about them in the log. */
const withoutSettingsLog = (output: string): string =>
  output.replace(/^.*"msg":"(invalid dex yaml config|invalid oidc config).*\n/gm, '').replace(/\n+/g, '\n');

const settingsFile = (data: Record<string, string>): string =>
  stringifyYaml({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'argocd-cm' }, data });

// Validation

const GROUPS = ['accounts', 'general', 'kustomize', 'resource-overrides'];
const GITHUB = `connectors:
- type: github
  name: GitHub
  config:
    clientID: aabbccddeeff00112233
    clientSecret: aabbccddeeff00112233`;
const OIDC = `
name: Okta
issuer: https://dev-123456.oktapreview.com
clientID: aaaabbbbccccddddeee
clientSecret: aaaabbbbccccddddeee`;
const SETTINGS: readonly Record<string, string>[] = [
  {},
  { 'dex.config': 'abcdefg' },
  { url: 'https://argocd.example.com', 'oidc.config': OIDC },
  { 'oidc.config': OIDC },
  { 'oidc.config': 'a: [' },
  { 'dex.config': GITHUB },
  { url: 'https://argocd.example.com', 'dex.config': GITHUB },
  { 'kustomize.buildOptions': 'updated-options' },
  {
    'kustomize.buildOptions': 'updated-options (2 versions)',
    'kustomize.versions.v123': 'binary-123',
    'kustomize.versions.v321': 'binary-321',
  },
  { 'accounts.user1': 'apiKey, login', 'accounts.user2': 'login', 'accounts.user3': 'apiKey' },
  { 'accounts.user1': 'unknown' },
  { 'accounts.user2.enabled': 'maybe' },
  {
    'resource.customizations': `
admissionregistration.k8s.io/MutatingWebhookConfiguration:
  ignoreDifferences: |
  jsonPointers:
  - /webhooks/0/clientConfig/caBundle`,
  },
  { 'resource.customizations': 'a: [' },
  { 'resource.customizations.health.example.com_Thing': 'return {}' },
];
SETTINGS.forEach((data, index) => {
  const more = { files: { 'cm.yaml': settingsFile(data) }, edit: withoutSettingsLog };
  add('validate --argocd-cm-path cm.yaml', more);
  const group = GROUPS[index % GROUPS.length] ?? '';
  add(`validate --argocd-cm-path cm.yaml --group ${group}`, more);
});
add('validate');
add('validate --load-cluster-settings', { cluster: withArgoCd(), edit: withoutSettingsLog });
add('validate --load-cluster-settings -n default', { cluster: withArgoCd() });
add('validate --argocd-cm-path cm.yaml', { files: { 'cm.yaml': 'data: [' } });
add('validate --argocd-cm-path cm.yaml', { files: { 'cm.yaml': 'data: x' } });
add('validate --argocd-cm-path {home}/cm.yaml');
add('validate --argocd-cm-path cm.yaml --argocd-secret-path secret.yaml --group general', {
  files: {
    'cm.yaml': settingsFile({ url: 'https://argocd.example.com', 'oidc.config': OIDC }),
    'secret.yaml':
      'apiVersion: v1\nkind: Secret\nmetadata: {name: argocd-secret}\ndata: {server.secretkey: a2V5}\n',
  },
});
add('');
add('unknown');

// Resource overrides

const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
  labels:
    app: nginx
spec:
  replicas: 0`;
const CUSTOM = `apiVersion: example.com/v1alpha1
kind: ExampleResource
metadata:
  name: example-resource
  labels:
    app: example
spec:
  replicas: 0`;
const CRON_JOB = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: hello
  namespace: test-ns
  uid: "123"
spec:
  schedule: "* * * * *"`;
const RESOURCES = { 'deployment.yaml': DEPLOYMENT, 'custom.yaml': CUSTOM, 'cron.yaml': CRON_JOB };
const ACTIONS = `apps/Deployment:
  actions: |
    discovery.lua: |
      actions = {}
      actions["resume"] = {["disabled"] = false}
      actions["restart"] = {["disabled"] = true}
      return actions
    definitions:
    - name: test
      action.lua: |
        obj.metadata.labels["test"] = 'updated'
        return obj
    - name: broken
      action.lua: |
        return nothing.here
    - name: same
      action.lua: |
        return obj
`;
const CREATES = `batch/CronJob:
  actions: |
    discovery.lua: |
      actions = {}
      actions["create-a-job"] = {["disabled"] = false}
      return actions
    definitions:
    - name: test
      action.lua: |
        job1 = {}
        job1.apiVersion = "batch/v1"
        job1.kind = "Job"
        job1.metadata = {}
        job1.metadata.name = "hello-1"
        job1.metadata.namespace = "obj.metadata.namespace"
        impactedResource1 = {}
        impactedResource1.operation = "create"
        impactedResource1.resource = job1
        result = {}
        result[1] = impactedResource1
        return result
`;
const OVERRIDES: readonly string[] = [
  '',
  'apps/Deployment: {}\nexample.com/ExampleResource: {}',
  ACTIONS,
  CREATES,
  'apps/Deployment:\n  ignoreDifferences: |\n    jsonPointers:\n    - /spec\n',
  'apps/Deployment:\n  ignoreResourceUpdates: |\n    jsonPointers:\n    - /metadata/labels\n',
  'apps/Deployment:\n  ignoreDifferences: |\n    jqPathExpressions:\n    - .spec.replicas\n',
  'example.com/ExampleResource:\n  health.lua: |\n    return { status = "Progressing", message = "wait" }\n',
  'example.com/*:\n  health.lua: |\n    return { status = "Progressing" }\n',
  'example.com/*:\n  health.lua: |\n    return nothing.here\n',
];
const override = (args: string, customizations: string, more: Partial<Case> = {}): void =>
  add(`resource-overrides ${args} --argocd-cm-path cm.yaml`, {
    files: {
      ...RESOURCES,
      'cm.yaml': settingsFile(customizations === '' ? {} : { 'resource.customizations': customizations }),
    },
    ...more,
  });
for (const customizations of OVERRIDES) {
  for (const command of ['ignore-differences', 'ignore-resource-updates', 'health', 'list-actions'])
    override(`${command} ${random.pick(Object.keys(RESOURCES))}`, customizations);
  override('run-action deployment.yaml test', customizations);
}
override('ignore-differences deployment.yaml', OVERRIDES[4] ?? '');
override('ignore-resource-updates deployment.yaml', OVERRIDES[5] ?? '');
override('ignore-differences deployment.yaml', OVERRIDES[6] ?? '');
for (const index of [7, 8, 9]) override('health custom.yaml', OVERRIDES[index] ?? '');
override('list-actions deployment.yaml', ACTIONS);
override('list-actions cron.yaml', CREATES);
override('run-action cron.yaml test', CREATES);
for (const action of ['test', 'restart', 'broken', 'same', 'none'])
  override(`run-action deployment.yaml ${action}`, ACTIONS);
override('run-action deployment.yaml', ACTIONS);
for (const command of ['', 'health', 'list-actions', 'ignore-differences', 'ignore-resource-updates'])
  add(['resource-overrides', command]);
override('health {home}/missing.yaml', '');
override('health broken.yaml', '', { files: { 'cm.yaml': settingsFile({}), 'broken.yaml': 'a: [' } });

// Access

const POLICY = `p, role:user, clusters, get, *, allow
p, role:user, clusters, get, https://kubernetes*, deny
p, role:user, projects, get, *, allow
p, role:user, applications, get, *, allow
p, role:user, applications, create, */*, allow
p, role:user, applications, delete, *, allow
p, role:user, applications, delete, */guestbook, deny
p, role:user, applicationsets, create, */*, allow
p, role:user, applicationsets, delete, */*, allow
p, role:test, certificates, get, *, allow
p, role:test, logs, get, */*, allow
p, role:test, exec, create, */*, allow
p, log-allow-user, logs, get, */*, allow
p, log-deny-user, logs, get, */*, deny
g, test, role:user
`;
const POLICIES: Record<string, string> = {
  'policy.csv': POLICY,
  'policy.yaml': stringifyYaml({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    data: {
      'policy.csv': POLICY,
      'policy.default': 'role:unknown',
      'policy.more.csv': 'g, web, role:test\n',
    },
  }),
  'regex.yaml': stringifyYaml({
    kind: 'ConfigMap',
    data: { 'policy.csv': 'p, role:.*, clusters, get, .+example.*, allow\n', 'policy.matchMode': 'regex' },
  }),
  'broken.csv': 'p, role:user, clusters\nx, y\n',
  'group.csv': 'g, "example:Site Reliability", role:admin\ng, proj:web:deployer, role:readonly\n',
};
/** The original needs a kubeconfig in any case. */
const rbac = (args: string | string[], more: Partial<Case> = {}): void =>
  add(['rbac', ...(typeof args === 'string' ? args.split(' ') : args)], {
    files: POLICIES,
    cluster: withArgoCd(),
    ...more,
  });
const SUBJECTS = [
  'role:user',
  'role:test',
  'test',
  'log-allow-user',
  'log-deny-user',
  'web',
  'role:admin',
  'other',
];
const OBJECTS = [
  '*/*',
  '*',
  'default/guestbook',
  'https://kubernetes.default.svc',
  'https://x.example.com',
  '',
];
const ACTION_NAMES = [
  'get',
  'create',
  'delete',
  'update',
  'sync',
  'invoke',
  'action/apps/Deployment/restart',
  'get/x',
  'none',
];
const RESOURCE_NAMES = [
  'applications',
  'app',
  'clusters',
  'cert',
  'logs',
  'exec',
  'proj',
  'repos',
  'write-repositories',
  'extension',
  'gpgkey',
  'account',
  'applicationsets',
  'none',
];
for (let i = 0; i < 120; i++) {
  const object = random.pick(OBJECTS);
  rbac([
    'can',
    random.pick(SUBJECTS),
    random.pick(ACTION_NAMES),
    random.pick(RESOURCE_NAMES),
    ...(object === '' ? [] : [object]),
    '--policy-file',
    random.pick(['policy.csv', 'policy.yaml', 'regex.yaml']),
    ...(random.chance(0.2) ? ['--strict=false'] : []),
    ...(random.chance(0.1) ? ['--quiet'] : []),
    ...(random.chance(0.1) ? ['--default-role', 'role:admin'] : []),
    ...(random.chance(0.1) ? ['--use-builtin-policy=false'] : []),
  ]);
}
rbac('');
rbac('can');
rbac('can a get app');
rbac('can a get app x --policy-file policy.csv --namespace argocd');
rbac('can a get app x y --policy-file policy.csv');
rbac('can a get app --policy-file {home}/missing.csv');
rbac('can a get app --policy-file broken.csv');
rbac(['can', 'example:Site Reliability', 'get', 'app', '--policy-file', 'group.csv']);
rbac('can proj:web:deployer get app --policy-file group.csv');
rbac('can ops get app --namespace argocd');
rbac('can other delete app --namespace argocd');
rbac('can other delete app --namespace default');
rbac('can other delete app -n argocd --context none', { cluster: withArgoCd() });
// The original says `<nil>` instead of what is wrong.
const edit = (output: string): string => output.replace(/(Policy is invalid): .*/, '$1');
for (const file of Object.keys(POLICIES)) rbac(`validate --policy-file ${file}`, { edit });
rbac('validate');
rbac('validate a');
rbac('validate --policy-file {home}/missing.csv');
rbac('validate --policy-file policy.csv --namespace argocd');
rbac('validate --namespace argocd');
rbac('validate --namespace argocd', {
  edit,
  cluster: withArgoCd(configMap('argocd-rbac-cm', { 'policy.csv': 'x, y, z\n' })),
});
rbac('validate --namespace default', { cluster: withArgoCd() });

compareWithOriginal('admin-settings', cases);
