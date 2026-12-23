/** What an installation of Argo CD needs in a real cluster: namespaces, settings, a project and a Git repository. */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { KubeClient, type ResourceType } from '../../../src/cluster/client.ts';
import type { ClusterConnection } from '../../../src/cluster/config.ts';
import { stringifyJson } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { clusterConnection } from '../../cluster/support/k3s.ts';

/** Namespace of Argo CD. It is the same for both implementations, which run one after the other. */
export const NAMESPACE = 'e2e-argocd';
/** A fixed directory, since its name occurs in what we compare. */
export const DIRECTORY = '/tmp/argocd-typescript-e2e';
export const REPOSITORY = `file://${DIRECTORY}/repository`;
export const CLUSTER = 'k3s';

const type = (group: string, version: string, name: string, namespaced = true): ResourceType => ({
  group,
  version,
  name,
  namespaced,
});
export const TYPES = {
  namespaces: type('', 'v1', 'namespaces', false),
  configMaps: type('', 'v1', 'configmaps'),
  secrets: type('', 'v1', 'secrets'),
  events: type('', 'v1', 'events'),
  jobs: type('batch', 'v1', 'jobs'),
  pods: type('', 'v1', 'pods'),
  applications: type('argoproj.io', 'v1alpha1', 'applications'),
  projects: type('argoproj.io', 'v1alpha1', 'appprojects'),
} as const;

/** Kinds of objects outside of namespaces that scenarios create. A run that was stopped leaves them behind. */
const GLOBAL_TYPES = [
  type('apiregistration.k8s.io', 'v1', 'apiservices', false),
  type('apiextensions.k8s.io', 'v1', 'customresourcedefinitions', false),
  type('rbac.authorization.k8s.io', 'v1', 'clusterroles', false),
  type('rbac.authorization.k8s.io', 'v1', 'clusterrolebindings', false),
  type('scheduling.k8s.io', 'v1', 'priorityclasses', false),
  type('storage.k8s.io', 'v1', 'storageclasses', false),
  type('admissionregistration.k8s.io', 'v1', 'validatingwebhookconfigurations', false),
  type('admissionregistration.k8s.io', 'v1', 'mutatingwebhookconfigurations', false),
];

const labels = { 'app.kubernetes.io/part-of': 'argocd' };
const encoded = (values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, btoa(value)]));

/** The credentials of the test cluster in the form of Argo CD. */
const clusterSecret = ({ server, config }: ClusterConnection): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: {
    name: 'cluster-k3s',
    labels: { ...labels, 'argocd.argoproj.io/secret-type': 'cluster' },
  },
  data: encoded({ name: CLUSTER, server, config: stringifyJson(config) }),
});

export class World {
  readonly client = new KubeClient(clusterConnection(), { qps: 200, burst: 400 });

  /** Creates the namespace of Argo CD with its settings. */
  async install(settings: Record<string, string>): Promise<void> {
    const { client } = this;
    const inNamespace = { namespace: NAMESPACE };
    await client.create(TYPES.namespaces, {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: NAMESPACE },
    });
    for (const [name, data] of Object.entries({ 'argocd-cm': settings, 'argocd-rbac-cm': {} }))
      await client.create(
        TYPES.configMaps,
        { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, labels }, data },
        inNamespace,
      );
    const secret: KubernetesObject = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'argocd-secret', labels },
      data: encoded({ 'server.secretkey': 'e2e' }),
    };
    await client.create(TYPES.secrets, secret, inNamespace);
    await client.create(TYPES.secrets, clusterSecret(clusterConnection()), inNamespace);
    const project = {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'AppProject',
      metadata: { name: 'default' },
      spec: {
        sourceRepos: ['*'],
        destinations: [{ server: '*', namespace: '*' }],
        clusterResourceWhitelist: [{ group: '*', kind: '*' }],
      },
    };
    await client.create(TYPES.projects, project, inNamespace);
  }

  /** Deletes objects outside of namespaces that applications of a run deployed. */
  async #deleteGlobalObjects(): Promise<void> {
    for (const type of GLOBAL_TYPES)
      for (const { metadata } of (await this.client.list(type)).items)
        if (/^[^:]*:[^:]*:e2e-/.test(metadata?.annotations?.['argocd.argoproj.io/tracking-id'] ?? ''))
          await this.client.delete(type, metadata?.name ?? '').catch(() => undefined);
  }

  /** Deletes the namespaces of a run and waits until they are gone. Applications must be gone already. */
  async uninstall(): Promise<void> {
    const { client } = this;
    const { items } = await client.list(TYPES.namespaces);
    const names = items.map(({ metadata }) => metadata?.name ?? '').filter((name) => name.startsWith('e2e-'));
    const finalizers = { metadata: { finalizers: null } };
    if (names.includes(NAMESPACE))
      for (const { metadata } of (await client.list(TYPES.applications, { namespace: NAMESPACE })).items)
        if (metadata?.finalizers)
          await client.patch(TYPES.applications, metadata.name ?? '', 'merge', finalizers, {
            namespace: NAMESPACE,
          });
    // An API service without a server would keep all namespaces from going away.
    await this.#deleteGlobalObjects();
    await Promise.all(
      names.map(async (name) => {
        const isGone = async (): Promise<boolean> =>
          client.get(TYPES.namespaces, name).then(
            () => false,
            () => true,
          );
        await client.delete(TYPES.namespaces, name).catch(() => undefined);
        // Hooks that are never deleted keep their finalizer.
        for (const type of [TYPES.jobs, TYPES.pods, TYPES.configMaps])
          for (const { metadata } of (await client.list(type, { namespace: name })).items)
            if (metadata?.finalizers)
              await client
                .patch(type, metadata.name ?? '', 'merge', finalizers, { namespace: name })
                .catch(() => undefined);
        while (!(await isGone())) await new Promise((resolve) => setTimeout(resolve, 500));
      }),
    );
  }
}

const git = (repository: string, ...args: string[]): string =>
  execFileSync('git', ['-C', join(DIRECTORY, repository), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim();

/** Creates a repository below {@link DIRECTORY}, from a directory if one is given, and returns its URL. */
export function createRepository(name: string, source?: string): string {
  const repository = join(DIRECTORY, name);
  rmSync(repository, { recursive: true, force: true });
  mkdirSync(repository, { recursive: true });
  if (source !== undefined) cpSync(source, repository, { recursive: true, verbatimSymlinks: true });
  git(name, 'init', '--quiet', '--initial-branch=main');
  commit(name, {});
  return `file://${repository}`;
}

/** Commits changed files; `null` deletes one. The commit is the same whenever the content is. */
export function commit(repository: string, files: Readonly<Record<string, string | null>>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(DIRECTORY, repository, name);
    if (content === null) rmSync(path);
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
  git(repository, 'add', '--all', '--force');
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
  git(repository, ...identity, 'commit', '--quiet', '--allow-empty', '--message', 'Change');
}
