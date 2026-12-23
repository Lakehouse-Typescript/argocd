/** `argocd admin app`, `argocd admin proj` and `argocd admin notifications`. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import { stringifyYaml } from '../../src/yaml/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { configMap, projects, secret, withArgoCd } from './support/admin-world.ts';
import { CREATE, FILES } from './support/app-flags.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { guestbook } from './support/world.ts';

const random = new Random(SEED);
const cases: Record<string, Case> = {};
const add = (line: string | string[], more: Partial<Case> = {}): void => {
  const args = typeof line === 'string' ? line.split(' ') : line;
  cases[`${Object.keys(cases).length} admin ${args.join(' ')}`] = {
    args: ['admin', ...args],
    files: FILES,
    ...more,
  };
};

// Manifests of applications

add('app');
add('app generate-spec');
add(
  'app generate-spec web --repo https://git.example.com/apps.git --path web --dest-server https://kubernetes.default.svc',
);
add('app generate-spec web --name other --repo https://git.example.com/apps.git');
add('app generate-spec -f app.yaml');
add('app generate-spec -f app.yaml -o json');
add('app generate-spec -f app.yaml -o wide');
add('app generate-spec -f two.yaml');
add('app generate-spec -f app.yaml --set-finalizer --path changed -l a=b');
add('app generate-spec -f app.yaml --path changed --inline', {
  outputs: ['app.yaml', 'app.yaml.back'],
});
add('app generate-spec web --inline');
add('app generate-spec -f own.json -i -o json', {
  files: { 'own.json': `{"apiVersion": "argoproj.io/v1alpha1",${FILES['app.json'].slice(1)}` },
  outputs: ['own.json', 'own.json.back'],
});
const { upsert: _upsert, 'app-namespace': _namespace, ...SPEC } = CREATE;
for (let i = 0; i < 60; i++)
  add(['app', 'generate-spec', ...(random.chance(0.8) ? ['web'] : []), ...randomFlags(random, SPEC, 6)]);

// Results of comparisons

const results = (...applications: object[]): string => stringifyYaml({ applications });
const synced = { name: 'a', health: 'Healthy', sync: { status: 'Synced', comparedTo: {} }, conditions: null };
const files = {
  'one.yaml': results(synced, { name: 'c', health: 'Healthy' }),
  'two.yaml': results(
    { name: 'b', health: 'Degraded', conditions: [{ type: 'SyncError', message: 'x' }] },
    { ...synced, health: 'Progressing' },
  ),
  'none.yaml': 'applications: null\n',
  'broken.yaml': 'applications: [\n',
};
for (const args of ['', 'one.yaml', 'one.yaml two.yaml three.yaml'])
  add(['app', 'diff-reconcile-results', ...args.split(' ').filter(Boolean)], { files });
for (const pair of ['one.yaml one.yaml', 'one.yaml two.yaml', 'two.yaml one.yaml', 'one.yaml none.yaml'])
  add(`app diff-reconcile-results ${pair}`, { files });
add('app diff-reconcile-results one.yaml broken.yaml', { files });
add('app diff-reconcile-results {home}/missing.yaml one.yaml', { files });

for (const args of [
  'get-reconcile-results',
  'get-reconcile-results a b',
  'get-reconcile-results out.yaml',
  'get-reconcile-results out.yaml -o json',
  'get-reconcile-results out.yaml --o json',
  'get-reconcile-results out.yaml --o wide',
  'get-reconcile-results out.yaml --l team=web',
  'get-reconcile-results out.yaml --l none=x',
  'get-reconcile-results out.yaml --l =',
  'get-reconcile-results out.yaml --context none',
  'get-reconcile-results missing/out.yaml',
])
  add(`app ${args}`, { cluster: withArgoCd(), outputs: ['out.yaml'] });

// Projects

const PROJECT: Pool = {
  description: ['Web team', ''],
  dest: ['https://kubernetes.default.svc,web', 'https://a.example.com,*', 'broken'],
  src: ['https://git.example.com/a.git', '*'],
  'signature-keys': ['D56C4FCA57A46444'],
  'orphaned-resources': [true],
  'allow-cluster-resource': ['Namespace', 'example.com/Secret'],
  'deny-namespaced-resource': ['apps/Deployment', 'Pod'],
  'source-namespaces': ['a,b'],
  'dest-service-accounts': ['https://a.example.com,web,deployer'],
  output: ['yaml', 'json', 'name'],
};
const PROJECT_FILE = stringifyYaml({ ...projects[1], metadata: { name: 'platform' } });
add('proj');
add('proj generate-spec');
add('proj generate-spec web');
add('proj generate-spec web --inline');
add('proj generate-spec -f project.yaml', { files: { 'project.yaml': PROJECT_FILE } });
add('proj generate-spec -f project.yaml -i --description new', {
  files: { 'project.yaml': PROJECT_FILE },
  outputs: ['project.yaml', 'project.yaml.back'],
});
for (let i = 0; i < 15; i++) add(['proj', 'generate-spec', 'web', ...randomFlags(random, PROJECT, 4)]);

const everywhere = { cluster: withArgoCd() };
for (const args of [
  '',
  '*',
  '* set',
  '* set sync',
  '* set sync --scope *',
  '* set sync --scope * --permission deny',
  '* set sync --scope * --permission deny --resource applications',
  '* set sync --scope * --permission deny --resource applications --dry-run=false',
  'plat* set action/* --scope web --permission allow --resource applications --role deploy* --dry-run=false',
  'plat* set action/* --scope web --permission allow --resource applications --role [',
  'none set action/* --scope web --permission allow --resource applications',
  '[ set action/* --scope web --permission allow --resource applications',
  '* remove sync',
  '* remove sync --dry-run=false',
  '* remove none --dry-run=false',
  '* change sync',
])
  add(['proj', 'update-role-policy', ...args.split(' ').filter(Boolean)], everywhere);

const ROLE = `apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: {name: admin}
rules:
- {apiGroups: [''], resources: [pods, pods/log, services, unknown, namespaces], verbs: [create, get]}
- {apiGroups: [apps, batch], resources: [deployments, jobs], verbs: [Create]}
- {apiGroups: [batch], resources: [jobs], verbs: [get, list]}
- {apiGroups: [batch], resources: [cronjobs], verbs: ['*']}
- {nonResourceURLs: ['/healthz'], verbs: [create]}
`;
const roles = {
  'role.yaml': ROLE.replace(/^- \{nonResource.*\n/m, ''),
  'broken.yaml': 'rules: [\n',
};
for (const args of [
  '',
  'role.yaml',
  'role.yaml web',
  'broken.yaml web',
  '{home}/missing.yaml web',
  'role.yaml web -o out.yaml',
])
  add(['proj', 'generate-allow-list', ...args.split(' ').filter(Boolean)], {
    ...everywhere,
    files: roles,
    outputs: ['out.yaml'],
  });

// Notifications

const TEMPLATES: Record<string, string> = {
  'template.short': 'message: "Hello {{.app.metadata.name}}"',
  'template.token': 'message: "{{.secrets.token | toString}}"\nemail: {subject: s}',
  'template.details': 'message: "{{(call .repo.GetCommitMetadata .app.status.sync.revision).Message}}"',
  'template.broken': 'message: "{{"',
  'trigger.on-sync':
    '- {when: app.status.sync.status == "OutOfSync", send: [short], description: Not in sync}',
  'trigger.on-none': '- {when: app.metadata.name == "none", send: [short, token]}',
  context: 'environment: test',
};
const notifications = (names: readonly string[]): KubernetesObject =>
  configMap(
    'argocd-notifications-cm',
    Object.fromEntries(Object.entries(TEMPLATES).filter(([name]) => names.includes(name))),
  );
const usual = notifications(Object.keys(TEMPLATES).filter((name) => name !== 'template.broken'));
const notifying = withArgoCd(usual, secret('argocd-notifications-secret', { token: 'hidden' }));
const more: Partial<Case> = {
  cluster: notifying,
  files: {
    'cm.yaml': stringifyYaml(usual),
    'secret.yaml':
      'apiVersion: v1\nkind: Secret\nmetadata: {name: argocd-notifications-secret}\nstringData: {token: own}\n',
    'app.yaml': stringifyYaml({ apiVersion: 'argoproj.io/v1alpha1', kind: 'Application', ...guestbook }),
  },
};
for (const args of [
  '',
  'trigger',
  'trigger other',
  'trigger get',
  'trigger get on-sync',
  'trigger get none',
  'trigger get on-sync on-none',
  'trigger get -o yaml',
  'trigger get on-sync -o json',
  'trigger get -o other',
  'trigger run',
  'trigger run on-sync',
  'trigger run on-sync guestbook',
  'trigger run on-none guestbook',
  'trigger run on-sync missing',
  'trigger run on-sync app.yaml --config-map cm.yaml --secret :empty',
  'trigger get --config-map cm.yaml --secret :empty',
  'template',
  'template get',
  'template get short',
  'template get -o wide',
  'template get -o json',
  'template notify',
  'template notify short',
  'template notify short guestbook',
  'template notify token guestbook',
  'template notify token guestbook --secret secret.yaml',
  'template notify token guestbook --secret :empty',
  'template notify none guestbook',
  'template notify short guestbook --recipient email:a@example.com',
])
  add(['notifications', ...args.split(' ').filter(Boolean)], more);
add('notifications template get', { cluster: withArgoCd() });
add('notifications template get', { cluster: withArgoCd(notifications(['template.broken'])) });
add('notifications template get --config-map -', { ...more, input: stringifyYaml(usual) });
add('notifications template get --context none', more);

compareWithOriginal('admin-app', cases);
