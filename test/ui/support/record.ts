/**
 * Records what the original API server answers, for the fake one of the browser tests.
 *
 * `KUBECONFIG_TEST=... node test/ui/support/record.ts <directory>` installs the original into the cluster, brings its
 * applications into many states, and writes `test/ui/fixtures/recorded.json`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Application, ApplicationTree, ResourceNode } from '../../../src/api/types.ts';
import { type Live, NAMESPACE, PASSWORD, startLive, stopGpgAgent, TYPES } from './live.ts';

/** Answers by path and query, such as `/v1/applications/ui-worker/links?appNamespace=ui-argocd`. */
export type Recording = Record<string, unknown>;

const TARGET = fileURLToPath(new URL('../fixtures/recorded.json', import.meta.url));
/** Of these all details are recorded, of the others only what lists show. */
const DETAILED = [
  'ui-guestbook',
  'ui-worker',
  'ui-broken',
  'ui-combined',
  'ui-missing',
  'ui-manual',
  'ui-storefront',
];
const CERTIFICATE_HOST = 'git.example.com';

class Recorder {
  readonly recording: Recording = {};
  readonly #live: Live;
  #cookie = '';

  constructor(live: Live) {
    this.#live = live;
  }

  async request(verb: string, path: string, body?: unknown): Promise<Response> {
    const response = await fetch(`${this.#live.url}/api${path}`, {
      method: verb,
      headers: { 'Content-Type': 'application/json', Cookie: this.#cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${verb} ${path}: ${response.status} ${await response.text()}`);
    return response;
  }

  async login(): Promise<void> {
    const response = await this.request('POST', '/v1/session', { username: 'admin', password: PASSWORD });
    this.#cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  }

  /** Records an answer. Errors are answers too. */
  async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.#live.url}/api${path}`, { headers: { Cookie: this.#cookie } });
    const text = await response.text();
    // Logs have one message in each line. The one that says that they have ended is not true for a running container.
    const value: unknown = path.includes('/logs?')
      ? text
          .split('\n')
          .flatMap((line) => (line === '' || line.includes('"last":true') ? [] : [JSON.parse(line)]))
      : JSON.parse(text);
    this.recording[path] = response.ok ? value : { status: response.status, error: value };
    return value as T;
  }

  async application(name: string): Promise<void> {
    const url = `/v1/applications/${name}`;
    const query = `appNamespace=${NAMESPACE}`;
    const application = await this.get<Application>(`${url}?${query}`);
    if (!DETAILED.includes(name)) return;
    const { nodes = [] } = await this.get<ApplicationTree>(`${url}/resource-tree?${query}`);
    for (const part of ['managed-resources', 'events', 'syncwindows'])
      await this.get(`${url}/${part}?${query}`);
    await this.get(`${url}/links?namespace=${NAMESPACE}`);
    const { history = [], sync } = application.status ?? {};
    for (const revision of new Set([...history.map((entry) => entry.revision), sync?.revision]))
      if (revision) await this.get(`${url}/revisions/${revision}/metadata?${query}`);
    for (const node of nodes) await this.#resource(url, query, node);
  }

  async #resource(url: string, query: string, node: ResourceNode): Promise<void> {
    const { group = '', version = '', kind = '', namespace = '', name = '', uid = '' } = node;
    const parameters = `${query}&${new URLSearchParams({ namespace, resourceName: name, version, kind, group })}`;
    for (const part of ['resource', 'resource/links', 'resource/actions'])
      await this.get(`${url}/${part}?${parameters}`);
    const names = new URLSearchParams({ resourceUID: uid, resourceNamespace: namespace, resourceName: name });
    await this.get(`${url}/events?${query}&${names}`);
    if (kind === 'Pod' && name.startsWith('worker'))
      for (const container of ['worker', 'sidecar'])
        await this.get(
          `${url}/logs?${query}&${new URLSearchParams({ namespace, podName: name, container, tailLines: '60', sinceSeconds: '0' })}`,
        );
  }
}

/** The public part of a key that somebody signs commits with. */
function publicKey(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const run = (...args: string[]): string =>
    execFileSync('gpg', ['--homedir', home, '--batch', '--quiet', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const owner = 'Example Signer <signer@example.com>';
  try {
    run('--passphrase', '', '--quick-generate-key', owner, 'rsa2048', 'sign', 'never');
    return run('--armor', '--export', 'signer@example.com');
  } finally {
    stopGpgAgent(home);
  }
}

/** Brings the installation into states that only people make. */
async function prepare(recorder: Recorder, { client, repository }: Live, directory: string): Promise<void> {
  const guestbook = `/v1/applications/ui-guestbook`;
  const query = `appNamespace=${NAMESPACE}`;
  const until = async (is: (application: Application) => boolean): Promise<Application> => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const application = (await (
        await recorder.request('GET', `${guestbook}?${query}`)
      ).json()) as Application;
      if (is(application)) return application;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('the guestbook does not get into the wanted state');
  };
  await until(({ status }) => status?.sync?.status === 'Synced' && status.health?.status === 'Healthy');
  const file = 'guestbook/config.yaml';
  const settings = readFileSync(join(repository.directory, file), 'utf8');
  repository.commit(
    { [file]: settings.replace('greeting: hello', 'greeting: welcome') },
    'Greet people warmly',
  );
  await recorder.request('GET', `${guestbook}?${query}&refresh=normal`);
  const application = await until(({ status }) => status?.history?.length === 2);
  const { spec } = application;
  await recorder.request('PUT', guestbook, {
    ...application,
    spec: {
      ...spec,
      syncPolicy: { ...spec.syncPolicy, automated: { ...spec.syncPolicy?.automated, enabled: false } },
    },
  });
  await recorder.request('POST', `${guestbook}/rollback`, {
    name: 'ui-guestbook',
    id: 0,
    appNamespace: NAMESPACE,
  });
  await until(({ status }) => status?.history?.length === 3 && status.sync?.status === 'OutOfSync');

  await recorder.request('POST', '/v1/repositories', { repo: repository.url, type: 'git', name: 'examples' });
  await recorder.request('POST', '/v1/repocreds', {
    url: 'https://git.example.com/team',
    type: 'git',
    username: 'robot',
    password: 'not a real one',
  });
  const key = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '/dev/null', '-days', '3650'];
  const certificate = execFileSync('openssl', [...args, '-subj', `/CN=${CERTIFICATE_HOST}`], {
    stdio: 'pipe',
  });
  await recorder.request('POST', '/v1/certificates', {
    items: [
      { serverName: CERTIFICATE_HOST, certType: 'ssh', certSubType: 'ssh-ed25519', certData: btoa(key) },
      { serverName: CERTIFICATE_HOST, certType: 'https', certData: certificate.toString('base64') },
    ],
  });
  await recorder.request('POST', '/v1/gpgkeys', { keyData: publicKey(join(directory, 'gpg')) });
  await recorder.request('POST', '/v1/account/alice/token', { id: 'pipeline', expiresIn: 0 });
  await recorder.request('POST', '/v1/projects/storefront/roles/deployer/token', {
    id: 'pipeline',
    expiresIn: 0,
  });
  // A repository that cannot be reached. The API server would refuse to add it.
  await client.create(
    TYPES.secrets,
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'repository-lost', labels: { 'argocd.argoproj.io/secret-type': 'repository' } },
      data: { url: btoa('https://127.0.0.1:1/lost.git'), type: btoa('git'), project: btoa('storefront') },
    },
    { namespace: NAMESPACE },
  );
}

/** What does not belong into a public file, and what nobody looks at. */
function tidy(value: unknown, replace: (text: string) => string): unknown {
  if (typeof value === 'string') return replace(value);
  if (Array.isArray(value)) return value.map((item) => tidy(item, replace));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) => key !== 'managedFields' && key !== 'kubectl.kubernetes.io/last-applied-configuration',
      )
      .map(([key, item]) => [replace(key), tidy(item, replace)]),
  );
}

/** Manifests are JSON in strings, which have to be tidied inside. */
function tidyText(text: string, words: readonly (readonly [string, string])[]): string {
  const host = hostname();
  if (text === host) return 'node-1';
  const result = words
    .reduce((current, [word, other]) => current.replaceAll(word, other), text)
    .replace(new RegExp(` to ${host}$`), ' to node-1')
    .replace(new RegExp(`^default-scheduler-${host}$`), 'default-scheduler-node-1');
  if (!result.startsWith('{"')) return result;
  try {
    return JSON.stringify(tidy(JSON.parse(result), (part) => (part === host ? 'node-1' : part)));
  } catch {
    return result;
  }
}

if (import.meta.main) {
  const directory = process.argv[2];
  if (!directory) throw new Error('name a directory for logs and the repository');
  mkdirSync(directory, { recursive: true });
  const live = await startLive({ directory });
  try {
    const recorder = new Recorder(live);
    await recorder.get('/v1/session/userinfo');
    await recorder.login();
    await prepare(recorder, live, directory);
    for (const path of ['/v1/settings', '/v1/settings/plugins', '/version', '/v1/session/userinfo'])
      await recorder.get(path);
    const { items } = await recorder.get<{ items: Application[] }>('/v1/applications');
    for (const { metadata } of items) await recorder.application(metadata.name ?? '');
    const paths = [
      '/v1/projects',
      '/v1/projects/default/detailed',
      '/v1/projects/storefront',
      '/v1/projects/storefront/detailed',
      '/v1/projects/storefront/events',
      '/v1/projects/storefront/syncwindows',
      `/v1/applicationsets`,
      `/v1/applicationsets/regions?appsetNamespace=${NAMESPACE}`,
      `/v1/applicationsets/regions/events?appsetNamespace=${NAMESPACE}`,
      '/v1/repositories',
      '/v1/repocreds',
      '/v1/certificates',
      '/v1/gpgkeys',
      '/v1/clusters',
      `/v1/clusters/${encodeURIComponent('https://127.0.0.1:6443')}?id.type=url`,
      '/v1/account',
      '/v1/account/alice',
      '/v1/account/can-i/projects/update/default',
    ];
    for (const path of paths) await recorder.get(path);
    const words = [
      [live.repository.url, 'https://git.example.com/apps.git'],
      [directory, '/tmp/argocd'],
    ] as const;
    const recording = tidy(recorder.recording, (text) => tidyText(text, words)) as Recording;
    mkdirSync(join(TARGET, '..'), { recursive: true });
    const lines = Object.entries(recording).map(
      ([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
    );
    writeFileSync(TARGET, `{\n${lines.join(',\n')}\n}\n`);
  } finally {
    await live.close();
  }
}
