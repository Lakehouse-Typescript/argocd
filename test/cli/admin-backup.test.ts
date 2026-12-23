/** `argocd admin export`, `import` and the commands for passwords. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import { stringifyYaml } from '../../src/yaml/index.ts';
import { configMap, installation, projects, secret, withArgoCd } from './support/admin-world.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { guestbook, helmApp } from './support/world.ts';

const cases: Record<string, Case> = {};
const add = (line: string | string[], more: Partial<Case> = {}): void => {
  const args = typeof line === 'string' ? line.split(' ') : line;
  cases[`${Object.keys(cases).length} admin ${args.join(' ')}`] = {
    args: ['admin', ...args],
    cluster: withArgoCd(),
    ...more,
  };
};

const without = (name: string) => (api: Parameters<NonNullable<Case['cluster']>>[0]) => {
  withArgoCd()(api);
  const object = installation.find(({ metadata }) => metadata?.name === name);
  if (object) api.remove(object.apiVersion ?? '', object.kind ?? '', 'argocd', name);
};
const refusing = (part: string, reason = 'Forbidden', methods = ['GET']) => {
  const code = { Forbidden: 403, NotFound: 404, Conflict: 409 }[reason] ?? 500;
  return (api: Parameters<NonNullable<Case['cluster']>>[0]) => {
    withArgoCd()(api);
    api.intercept = ({ path, method }) =>
      path.includes(part) && methods.includes(method)
        ? {
            status: code,
            body: {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              reason,
              message: `refused ${part}`,
              code,
            },
          }
        : undefined;
  };
};

// Passwords

add('initial-password');
add('initial-password -n default');
add('initial-password', { cluster: without('argocd-initial-admin-secret') });
add('redis-initial-password', { cluster: withArgoCd(secret('argocd-redis', { auth: 'x' })) });
add('redis-initial-password', { cluster: withArgoCd(secret('argocd-redis', { other: 'x' })) });
add('redis-initial-password -n team-a', { cluster: refusing('/secrets', 'Forbidden', ['POST']) });

// Export

const elsewhere = (namespace: string): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name: `app-${namespace}`, namespace, annotations: { a: 'b' } },
  spec: { project: 'default', destination: { server: 'https://kubernetes.default.svc' } },
});
const apps = [elsewhere('team-a'), elsewhere('team-b')];

add('export');
add('export -n default');
add('export --strip-status');
add('export -o backup.yaml', { outputs: ['backup.yaml'] });
add('export -o missing/backup.yaml', { outputs: ['missing/backup.yaml'] });
add('export', { cluster: withArgoCd(...apps) });
add('export --application-namespaces team-a', { cluster: withArgoCd(...apps) });
add('export --application-namespaces team-* --applicationset-namespaces team-b', {
  cluster: withArgoCd(...apps),
});
add('export', {
  cluster: withArgoCd(...apps, configMap('argocd-cmd-params-cm', { 'application.namespaces': 'team-b, ' })),
});
add('export', { cluster: without('argocd-cmd-params-cm') });
// The original leaves the part of the output from before the error.
add('export', { cluster: without('argocd-rbac-cm'), edit: () => '' });
add('export', { cluster: refusing('/applicationsets') });
add('export', { cluster: refusing('/applicationsets', 'NotFound') });
add('export', { cluster: refusing('/appprojects'), edit: () => '' });
add('export', { config: null, cluster: withArgoCd(), files: { '.kube/config': '' } });
add('export --context none');
add('export --kubeconfig {home}/none');

// Import

const plain = (object: KubernetesObject): KubernetesObject => {
  const { status: _status, ...rest } = object;
  const { name = '', labels, annotations, finalizers } = object.metadata ?? {};
  return {
    ...rest,
    metadata: {
      name,
      ...(labels && { labels }),
      ...(annotations && { annotations }),
      ...(finalizers && { finalizers }),
    },
  };
};
const MAIN = ['argocd-cm', 'argocd-rbac-cm', 'argocd-ssh-known-hosts-cm', 'argocd-tls-certs-cm'];
const isExported = ({ kind, metadata }: KubernetesObject): boolean =>
  !['unrelated', 'argocd-initial-admin-secret', 'argocd-cmd-params-cm'].includes(metadata?.name ?? '') &&
  (kind !== 'ConfigMap' || MAIN.includes(metadata?.name ?? ''));
const everything = installation.filter(isExported).map(plain);
const yaml = (...objects: readonly object[]): string =>
  objects.map((object) => `${stringifyYaml(object)}---\n`).join('');
const [first] = everything;
const settings: KubernetesObject = { ...first, data: { url: 'https://other.example.com' } };
const newApp = plain({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name: 'new', labels: { skip: 'me' } },
  spec: { project: 'default', destination: { namespace: 'x' } },
});
const changedApp: KubernetesObject = {
  ...newApp,
  metadata: {
    name: 'guestbook',
    labels: { 'app.kubernetes.io/instance': 'other' },
    annotations: { 'argocd.argoproj.io/tracking-id': 'other' },
  },
};
const running: KubernetesObject = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  ...guestbook,
  metadata: {
    ...guestbook.metadata,
    labels: { 'app.kubernetes.io/instance': 'live' },
    annotations: { 'argocd.argoproj.io/tracking-id': 'live' },
  },
  operation: { sync: {} },
};
const withStatus = (app: typeof guestbook): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  ...app,
  metadata: plain(app as KubernetesObject).metadata ?? {},
});

const addImport = (args: string, more: Partial<Case> = {}): void => add(args, { sortsOutput: true, ...more });

add('import');
addImport('import a b');
addImport('import -', { input: '' });
addImport('import -', { input: yaml(...everything) });
addImport('import - --verbose', { input: yaml(...everything) });
addImport('import - --verbose --dry-run', { input: yaml(settings, newApp, changedApp) });
addImport('import backup.yaml --verbose', { files: { 'backup.yaml': yaml(settings, newApp, changedApp) } });
addImport('import backup.yaml --verbose --ignore-tracking', {
  files: { 'backup.yaml': yaml(settings, newApp, changedApp) },
  cluster: withArgoCd(running),
});
addImport('import missing.yaml');
addImport('import -', { input: 'a: [' });
addImport('import -', { input: 'a: b' });
addImport('import - --prune --prompts-enabled=false', { input: yaml(...everything) });
addImport('import - --prune --prompts-enabled=false', { input: yaml(...everything.slice(0, 4)) });
addImport('import - --prune --prompts-enabled=false', { input: yaml(...everything.slice(1)) });
addImport('import - --prune --dry-run', { input: yaml(...everything.slice(0, 5)) });
addImport('import backup.yaml --prune --prompts-enabled', {
  files: { 'backup.yaml': yaml(...everything.slice(0, 11)) },
  input: 'y\n',
});
addImport('import - --stop-operation --verbose', {
  input: yaml(withStatus(guestbook)),
  cluster: withArgoCd(running),
});
addImport('import - --stop-operation --verbose', { input: yaml(withStatus(guestbook)) });
addImport('import - --skip-resources-with-label skip=me --verbose', { input: yaml(settings, newApp) });
addImport('import - --skip-resources-with-label team=web --prune --prompts-enabled=false', {
  input: yaml(...everything.slice(0, 11)),
});
addImport('import - --skip-resources-with-label broken', { input: yaml(settings, newApp) });
for (const object of [settings, newApp, ...projects.map(plain)])
  for (const reason of ['Forbidden', 'NotFound', 'Conflict', 'InternalError'])
    addImport('import -', { input: yaml(object), cluster: refusing('/argocd/', reason, ['PUT', 'POST']) });
addImport('import - --override-on-conflict', {
  input: yaml(settings),
  cluster: refusing('/argocd/', 'Conflict', ['PUT']),
});
addImport('import -', { input: yaml(newApp), cluster: refusing('/applicationsets') });
addImport('import -', { input: yaml(newApp), cluster: refusing('/appprojects') });
const outside = { ...newApp, metadata: { name: 'new', namespace: 'team-a' } };
addImport('import - --verbose', { input: yaml(outside) });
addImport('import - --application-namespaces team-*', {
  input: yaml(outside, helmApp),
  cluster: withArgoCd(...apps),
});
addImport('import - --application-namespaces team-*', { input: yaml(outside), cluster: withArgoCd(...apps) });

compareWithOriginal('admin-backup', cases);
