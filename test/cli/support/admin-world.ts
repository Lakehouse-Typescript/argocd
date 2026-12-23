/** A cluster with an installation of Argo CD, for the commands of administrators. */
import type { KubernetesObject } from '../../../src/kube/types.ts';
import type { FakeApiServer } from '../../cluster/support/fake-api-server.ts';
import { guestbook, helmApp } from './world.ts';

const base64 = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, Buffer.from(value).toString('base64')]),
  );

const definition = (kind: string, plural: string): KubernetesObject => ({
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: { name: `${plural}.argoproj.io` },
  spec: {
    group: 'argoproj.io',
    scope: 'Namespaced',
    names: { kind, plural },
    versions: [{ name: 'v1alpha1', served: true, storage: true, schema: {} }],
  },
});

const PART_OF = { 'app.kubernetes.io/part-of': 'argocd' };

/** A ConfigMap of Argo CD. */
export const configMap = (name: string, data: Record<string, string>): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, namespace: 'argocd', labels: PART_OF },
  data,
});

/** A Secret with its type and labels. */
export const secret = (
  name: string,
  data: Record<string, string>,
  metadata: Partial<NonNullable<KubernetesObject['metadata']>> = {},
): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Secret',
  type: 'Opaque',
  metadata: { name, namespace: 'argocd', ...metadata },
  data: base64(data),
});

/** The secret with a cluster. `config` is what the login needs. */
export const clusterSecret = (
  name: string,
  server: string,
  config: object = {},
  more: Record<string, string> = {},
): KubernetesObject =>
  secretOfType(`cluster-${name}`, 'cluster', { name, server, config: JSON.stringify(config), ...more });

const secretOfType = (name: string, type: string, data: Record<string, string>): KubernetesObject =>
  secret(name, data, {
    uid: `uid-${name}`,
    labels: { 'argocd.argoproj.io/secret-type': type },
    annotations: { 'managed-by': 'argocd.argoproj.io' },
  });

/** An application as the API server has it. */
export const application = (app: object): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  ...structuredClone(app),
});

/** The projects of the installation. */
export const projects: readonly KubernetesObject[] = [
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'default', namespace: 'argocd' },
    spec: { sourceRepos: ['*'], destinations: [{ server: '*', namespace: '*' }] },
    status: {},
  },
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: {
      name: 'platform',
      namespace: 'argocd',
      finalizers: ['resources-finalizer.argocd.argoproj.io'],
    },
    spec: {
      sourceRepos: ['https://charts.example.com'],
      destinations: [{ name: 'production', namespace: 'metrics' }],
      roles: [
        {
          name: 'deployer',
          policies: [
            'p, proj:platform:deployer, applications, sync, platform/*, allow',
            'p, proj:platform:deployer, applications, get, platform/*, allow',
          ],
        },
        { name: 'reader' },
      ],
    },
  },
];

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** The objects of the installation, without the namespaces. */
export const installation: readonly KubernetesObject[] = [
  configMap('argocd-cm', { url: 'https://argocd.example.com', 'accounts.ci': 'apiKey' }),
  configMap('argocd-rbac-cm', {
    'policy.csv': 'g, example:web, role:admin\np, ops, applications, get, */*, allow',
    'policy.default': 'role:readonly',
  }),
  configMap('argocd-ssh-known-hosts-cm', { ssh_known_hosts: 'git.example.com ssh-ed25519 AAAA\n' }),
  configMap('argocd-tls-certs-cm', {}),
  configMap('argocd-cmd-params-cm', { 'server.insecure': 'true' }),
  secret('argocd-secret', { 'server.secretkey': 'key', 'admin.password': 'hash' }, { labels: PART_OF }),
  secret('argocd-initial-admin-secret', { password: 'first-password' }),
  secret('unrelated', { a: 'b' }),
  secretOfType('repo-1', 'repository', { url: 'https://git.example.com/apps.git', username: 'git' }),
  secretOfType('cluster-production', 'cluster', {
    server: 'https://production.example.com',
    name: 'production',
    config: '{"bearerToken":"token","tlsClientConfig":{"insecure":true,"serverName":"k8s"}}',
  }),
  ...projects,
  application(guestbook),
  application({
    ...helmApp,
    metadata: {
      ...helmApp.metadata,
      finalizers: ['resources-finalizer.argocd.argoproj.io'],
      annotations: { [LAST_APPLIED]: '{}' },
    },
  }),
  {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'ApplicationSet',
    metadata: { name: 'services', namespace: 'argocd', labels: { team: 'web' } },
    spec: {
      generators: [{ list: { elements: [{ name: 'a' }] } }],
      template: { metadata: { name: '{{name}}' }, spec: { project: 'default', destination: {} } },
    },
  },
];

/** Fills a cluster with an installation of Argo CD. `more` has objects to add or to replace. */
export const withArgoCd =
  (...more: readonly KubernetesObject[]) =>
  (api: FakeApiServer): void => {
    api.put(definition('Application', 'applications'));
    api.put(definition('AppProject', 'appprojects'));
    api.put(definition('ApplicationSet', 'applicationsets'));
    for (const name of ['argocd', 'team-a', 'team-b'])
      api.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
    for (const object of [...installation, ...more]) api.put(object);
  };
