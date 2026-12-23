/**
 * An installation of the original Argo CD in a real cluster, with applications in many states.
 *
 * `node test/ui/support/live.ts` starts it for work on the UI and stops it on Ctrl+C.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { KubeClient, type ResourceType } from '../../../src/cluster/client.ts';
import type { ClusterConnection } from '../../../src/cluster/config.ts';
import { stringifyJson } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { clusterConnection } from '../../cluster/support/k3s.ts';
import { Repository } from './repository.ts';

const ORIGINAL = ['/opt/oracle/bin/argocd'] as const;
const OURS = [process.execPath, fileURLToPath(new URL('../../../src/cli/main.ts', import.meta.url))] as const;
/** The namespace of Argo CD. All other namespaces of these tests start with `ui-` too. */
export const NAMESPACE = 'ui-argocd';
export const PASSWORD = 'correct horse battery';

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
  applications: type('argoproj.io', 'v1alpha1', 'applications'),
  applicationSets: type('argoproj.io', 'v1alpha1', 'applicationsets'),
  projects: type('argoproj.io', 'v1alpha1', 'appprojects'),
  jobs: type('batch', 'v1', 'jobs'),
} as const;

/** Stops the agent that `gpg` leaves running for a keyring. Agents of other keyrings are not touched. */
export function stopGpgAgent(keyring: string): void {
  spawnSync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { stdio: 'ignore' });
}

const labels = { 'app.kubernetes.io/part-of': 'argocd' };
const encoded = (values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, btoa(value)]));

const SETTINGS = {
  // Argo CD finds the resources of an application by its name in the whole cluster. Without this it would delete
  // those of another installation whose application has the same name.
  installationID: 'ui-tests',
  'accounts.alice': 'login, apiKey',
  'exec.enabled': 'true',
  'timeout.reconciliation': '60s',
  'resource.customizations.ignoreResourceUpdates.all': 'jsonPointers:\n  - /status\n',
  'application.links':
    '- url: https://dashboards.example.com/{{.app.metadata.name}}\n  title: Dashboard\n  description: Metrics of the application\n',
  'resource.links':
    '- url: https://logs.example.com/{{.resource.metadata.name}}\n  title: Log archive\n  if: resource.kind == "Pod"\n',
};

/** A running installation. */
export interface Live {
  /** Where the API server of the original listens, such as `http://127.0.0.1:1234`. */
  readonly url: string;
  readonly client: KubeClient;
  readonly repository: Repository;
  close(): Promise<void>;
}

/** Options for {@link startLive}. */
export interface LiveOptions {
  /** Where logs, the repository and other files go. */
  directory: string;
  /** Whether everybody may do everything without a login. */
  isAuthDisabled?: boolean;
  /** Whose API server runs. All others are those of the original. */
  server?: 'original' | 'ours';
  /** The path below which the API server works, such as `/argo`. */
  rootPath?: string | undefined;
  /** Static files that the API server serves. */
  assets?: string;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return typeof address === 'object' && address ? address.port : 0;
}

async function untilOpen(port: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const socket = connect(port, '127.0.0.1');
    const isOpen = await once(socket, 'connect').then(
      () => true,
      () => false,
    );
    socket.destroy();
    if (isOpen) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`nothing listens on port ${port}`);
}

/** Removes everything that an earlier run has left behind. */
export async function removeNamespaces(client: KubeClient): Promise<void> {
  const { items } = await client.list(TYPES.namespaces);
  const names = items.map(({ metadata }) => metadata?.name ?? '').filter((name) => name.startsWith('ui-'));
  const finalizers = { metadata: { finalizers: null } };
  if (names.includes(NAMESPACE))
    for (const kind of [TYPES.applicationSets, TYPES.applications])
      for (const { metadata } of (await client.list(kind, { namespace: NAMESPACE })).items) {
        const { name = '' } = metadata ?? {};
        const inNamespace = { namespace: NAMESPACE };
        await client.patch(kind, name, 'merge', finalizers, inNamespace).catch(() => undefined);
        await client.delete(kind, name, inNamespace).catch(() => undefined);
      }
  await Promise.all(
    names.map(async (name) => {
      await client.delete(TYPES.namespaces, name).catch(() => undefined);
      // Hooks wait for a controller that has already stopped.
      const { items: jobs } = await client.list(TYPES.jobs, { namespace: name });
      for (const { metadata } of jobs)
        await client
          .patch(TYPES.jobs, metadata?.name ?? '', 'merge', finalizers, { namespace: name })
          .catch(() => undefined);
      const isGone = (): Promise<boolean> =>
        client.get(TYPES.namespaces, name).then(
          () => false,
          () => true,
        );
      while (!(await isGone())) await new Promise((resolve) => setTimeout(resolve, 300));
    }),
  );
}

function clusterSecret({ server, config }: ClusterConnection): KubernetesObject {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: 'cluster-k3s',
      labels: { ...labels, 'argocd.argoproj.io/secret-type': 'cluster' },
    },
    data: encoded({ name: 'k3s', server, config: stringifyJson(config) }),
  };
}

async function install(client: KubeClient, repository: Repository): Promise<void> {
  const inNamespace = { namespace: NAMESPACE };
  const configMap = (name: string, data: Record<string, string>): KubernetesObject => ({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name, labels },
    data,
  });
  await client.create(TYPES.namespaces, {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name: NAMESPACE },
  });
  const configMaps = {
    'argocd-cm': SETTINGS,
    'argocd-rbac-cm': { 'policy.default': 'role:readonly' },
    'argocd-ssh-known-hosts-cm': { ssh_known_hosts: '' },
    'argocd-tls-certs-cm': {},
    'argocd-gpg-keys-cm': {},
  };
  for (const [name, data] of Object.entries(configMaps))
    await client.create(TYPES.configMaps, configMap(name, data), inNamespace);
  const password = bcrypt.hashSync(PASSWORD, 4);
  const modified = '2026-01-01T00:00:00Z';
  const secret: KubernetesObject = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: 'argocd-secret', labels },
    data: encoded({
      'server.secretkey': 'ui-tests',
      'admin.password': password,
      'admin.passwordMtime': modified,
      'accounts.alice.password': password,
      'accounts.alice.passwordMtime': modified,
    }),
  };
  await client.create(TYPES.secrets, secret, inNamespace);
  await client.create(TYPES.secrets, clusterSecret(clusterConnection()), inNamespace);
  for (const object of [...projects(), ...applications(repository.url)])
    await client.create(
      object.kind === 'AppProject'
        ? TYPES.projects
        : object.kind === 'ApplicationSet'
          ? TYPES.applicationSets
          : TYPES.applications,
      object,
      inNamespace,
    );
}

function projects(): KubernetesObject[] {
  const project = (name: string, spec: object): KubernetesObject => ({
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
  return [
    project('default', {}),
    project('storefront', {
      description: 'Everything that customers see',
      destinations: [{ name: 'k3s', namespace: 'ui-*' }],
      orphanedResources: { warn: true },
      roles: [
        {
          name: 'deployer',
          description: 'Used by the pipeline',
          policies: ['p, proj:storefront:deployer, applications, sync, storefront/*, allow'],
          groups: ['shop-team'],
        },
      ],
      syncWindows: [
        {
          kind: 'deny',
          schedule: '0 22 * * 5',
          duration: '8h',
          applications: ['nothing-*'],
          manualSync: true,
          timeZone: 'Europe/Berlin',
        },
        { kind: 'allow', schedule: '* * * * *', duration: '1h', applications: ['*'] },
      ],
    }),
  ];
}

/** Their names start with `ui-`, so that other installations in the same cluster do not take their resources either. */
function applications(repoURL: string): KubernetesObject[] {
  const destination = (namespace: string): object => ({ name: 'k3s', namespace });
  const automated = { automated: { prune: true, selfHeal: true }, syncOptions: ['CreateNamespace=true'] };
  const application = (
    name: string,
    spec: object,
    metadata: { labels?: Record<string, string> } = {},
  ): KubernetesObject => ({
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: { name: `ui-${name}`, ...metadata },
    spec: { project: 'default', destination: destination(`ui-${name}`), syncPolicy: automated, ...spec },
  });
  const source = (path: string, extra: object = {}): object => ({
    source: { repoURL, path, targetRevision: 'main', ...extra },
  });
  return [
    application('guestbook', source('guestbook'), { labels: { team: 'web', tier: 'frontend' } }),
    application('worker', source('worker'), { labels: { team: 'jobs' } }),
    application('broken', source('broken'), { labels: { team: 'jobs' } }),
    application('migration', source('hooks')),
    application('unreadable', source('invalid')),
    application('missing', source('does-not-exist')),
    application('manual', { ...source('guestbook'), syncPolicy: { syncOptions: ['CreateNamespace=true'] } }),
    application('storefront', {
      project: 'storefront',
      ...source('chart', {
        helm: {
          valueFiles: ['values-production.yaml'],
          parameters: [{ name: 'message', value: 'overridden' }],
        },
      }),
    }),
    application('catalog', { project: 'storefront', ...source('overlay') }),
    application('combined', {
      sources: [
        {
          repoURL,
          path: 'chart',
          targetRevision: 'main',
          helm: { valueFiles: ['$values/chart/values.yaml'] },
        },
        { repoURL, targetRevision: 'main', ref: 'values' },
        { repoURL, path: 'hooks', targetRevision: 'v1.0.0' },
      ],
    }),
    {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'ApplicationSet',
      metadata: { name: 'regions', labels: { team: 'web' } },
      spec: {
        goTemplate: true,
        generators: [{ list: { elements: ['north', 'south', 'west'].map((region) => ({ region })) } }],
        template: {
          metadata: { name: 'ui-region-{{.region}}', labels: { region: '{{.region}}' } },
          spec: {
            project: 'default',
            destination: destination('ui-region-{{.region}}'),
            syncPolicy: automated,
            source: { repoURL, path: 'guestbook', targetRevision: 'main' },
          },
        },
      },
    },
  ];
}

/** Starts Redis and all servers of the original. The cluster is the one that `KUBECONFIG_TEST` names. */
export async function startLive({
  directory,
  isAuthDisabled = false,
  server = 'original',
  rootPath,
  assets,
}: LiveOptions): Promise<Live> {
  const home = join(directory, 'home');
  mkdirSync(join(home, 'gpg'), { recursive: true, mode: 0o700 });
  const client = new KubeClient(clusterConnection(), { qps: 200, burst: 400 });
  await removeNamespaces(client);
  const repository = new Repository(join(directory, 'repository'));
  await install(client, repository);
  const children: ChildProcess[] = [];
  const start = (
    name: string,
    [command, ...first]: readonly [string, ...string[]],
    args: readonly string[],
  ): void => {
    const log = createWriteStream(join(directory, `${name}.log`));
    const child = spawn(command, [...first, ...args], {
      cwd: home,
      env: {
        ...process.env,
        PATH: `/opt/oracle/bin:${process.env.PATH}`,
        ARGOCD_BINARY_NAME: name,
        HOME: home,
        TMPDIR: home,
        ARGOCD_GNUPGHOME: join(home, 'gpg'),
        // The repo server would need a script of the original's image for it.
        ARGOCD_GPG_ENABLED: String(name === 'argocd-server'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    children.push(child);
  };
  const close = async (): Promise<void> => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null) continue;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await once(child, 'exit');
      clearTimeout(timer);
    }
    stopGpgAgent(join(home, 'gpg'));
    await removeNamespaces(client);
    client.close();
  };
  const [redis = 0, repo = 0, port = 0, ...metrics] = await Promise.all(Array.from({ length: 9 }, freePort));
  const metric = (index: number): string => String(metrics[index] ?? 0);
  const toRedis = ['--redis', `127.0.0.1:${redis}`];
  const toRepo = ['--repo-server', `127.0.0.1:${repo}`, '--repo-server-plaintext'];
  const kubeconfig = ['--kubeconfig', process.env.KUBECONFIG ?? '', '--namespace', NAMESPACE];
  try {
    start('redis', ['redis-server'], ['--port', String(redis), '--save', '', '--appendonly', 'no']);
    start('argocd-repo-server', ORIGINAL, [
      ...toRedis,
      ...['--port', String(repo), '--metrics-port', metric(0), '--disable-tls', '--client-ca-path', ''],
    ]);
    await Promise.all([untilOpen(redis), untilOpen(repo)]);
    start('argocd-application-controller', ORIGINAL, [
      ...[...toRedis, ...toRepo, ...kubeconfig],
      ...['--metrics-port', metric(1)],
    ]);
    start('argocd-applicationset-controller', ORIGINAL, [
      ...kubeconfig,
      ...['--argocd-repo-server', `127.0.0.1:${repo}`, '--repo-server-plaintext'],
      ...['--metrics-addr', `127.0.0.1:${metric(2)}`, '--probe-addr', `127.0.0.1:${metric(3)}`],
      ...['--webhook-addr', `127.0.0.1:${metric(4)}`],
    ]);
    start('argocd-server', server === 'ours' ? OURS : ORIGINAL, [
      ...[...toRedis, ...toRepo, ...kubeconfig],
      ...['--address', '127.0.0.1', '--port', String(port), '--metrics-port', metric(5), '--insecure'],
      ...(isAuthDisabled ? ['--disable-auth'] : []),
      ...(assets === undefined ? [] : ['--staticassets', assets]),
      ...(rootPath === undefined ? [] : ['--rootpath', rootPath]),
    ]);
    await untilOpen(port);
  } catch (error) {
    await close();
    throw error;
  }
  return { url: `http://127.0.0.1:${port}`, client, repository, close };
}

if (import.meta.main) {
  const directory = process.argv[2] ?? '/tmp/argocd-typescript-ui';
  const live = await startLive({
    directory,
    isAuthDisabled: process.env.DISABLE_AUTH === '1',
    server: process.env.API_SERVER === 'ours' ? 'ours' : 'original',
    rootPath: process.env.ROOT_PATH,
  });
  process.stdout.write(`${live.url}\n`);
  const stop = (): void => {
    live.close().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`${error}\n`);
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
