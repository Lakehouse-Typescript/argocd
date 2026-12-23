/** What a client of the repo server gets when a request fails, compared with the repo server of the original. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { ApplicationSource, Repository } from '../../src/api/types.ts';
import { errorMessage } from '../../src/errors.ts';
import { connectRepoServer, type RepoService, repoServerHandlers } from '../../src/repo/index.ts';
import { freePort, startRedis, until } from '../cache/support.ts';
import { TestRepository, temporaryDirectory } from '../git/support.ts';
import { startServer } from '../rpc/support.ts';
import { startRepoServer } from './service-support.ts';
import { missingTool } from './support.ts';

const FIXTURE = join(import.meta.dirname, '../fixtures/repo/errors.json.gz');
const ORIGINAL = process.env['ARGOCD'] ?? '/opt/oracle/bin/argocd';
/** Nobody listens here. */
const REFUSED = '127.0.0.1:1';

const CHART = 'apiVersion: v2\nname: c\nversion: 1.0.0\n';
const CONFIG_MAP = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n';
const DEPENDENCY = `- name: x\n  version: 1.0.0\n  repository: https://${REFUSED}/\n`;
const FILES = {
  'app/a.yaml': CONFIG_MAP,
  'broken/a.yaml': 'apiVersion: v1\nkind: a\nmetadata: [',
  'no-kind/a.yaml': 'a: b\n',
  'empty/x.txt': 'x',
  'list/a.yaml': 'apiVersion: v1\nkind: List\nitems: 5\n',
  'chart/Chart.yaml': CHART,
  'chart/templates/a.yaml': CONFIG_MAP,
  'chart/values.yaml': 'a: 1\n',
  'chart-template/Chart.yaml': CHART,
  'chart-template/templates/a.yaml': `${CONFIG_MAP}data:\n  a: {{ .Values.a.b.c }}\n`,
  'chart-broken/Chart.yaml': 'a: [',
  'chart-dependency/Chart.yaml': `${CHART}dependencies:\n${DEPENDENCY}`,
  'kustomize/kustomization.yaml': 'resources: [missing.yaml]\n',
  'kustomize-broken/kustomization.yaml': 'resources: [',
  'jsonnet/a.jsonnet': 'local a = 1; b',
  'jsonnet-numbers/a.jsonnet': '[1, 2]',
  'overrides/.argocd-source.yaml': 'helm: [',
  'overrides/a.yaml': CONFIG_MAP,
};

interface RequestParts {
  readonly repo?: Repository | undefined;
  readonly revision?: string;
  readonly source?: Partial<ApplicationSource>;
  readonly refs?: boolean;
}

type Call = (service: RepoService) => Promise<unknown>;

function callsFor(repo: Repository, empty: Repository): Record<string, Call> {
  const missing: Repository = { repo: 'file:///does/not/exist' };
  const charts: Repository = { repo: `https://${REFUSED}/`, type: 'helm' };
  const ociCharts: Repository = { repo: `${REFUSED}/x`, type: 'helm', enableOCI: true };
  const oci: Repository = { repo: `oci://${REFUSED}/x`, type: 'oci' };
  const unknown = 'a'.repeat(40);

  const sourceOf = (parts: Partial<ApplicationSource>): ApplicationSource => ({
    repoURL: repo.repo,
    targetRevision: 'master',
    ...parts,
  });
  const manifests = (path: string, parts: RequestParts = {}): Call => {
    const { source, revision = 'master', refs = false } = parts;
    const request = {
      repo: 'repo' in parts ? parts.repo : repo,
      revision,
      appName: 'a',
      namespace: 'x',
      noCache: true,
      applicationSource: sourceOf({ path, ...source }),
      projectName: 'p',
      projectSourceRepos: ['*'],
      ...(refs && { hasMultipleSources: true, refSources: {} }),
    };
    return (it) => it.generateManifest(request as never);
  };
  const chart = (from: Repository, revision: string): Call =>
    manifests('', { repo: from, revision, source: { repoURL: from.repo, chart: 'x' } });
  const details = (source: Partial<ApplicationSource>): Call => {
    const request = { repo, source: sourceOf(source) };
    return (it) => it.getAppDetails(request);
  };

  const paths = [...new Set(Object.keys(FILES).map((name) => name.split('/', 1)[0] ?? ''))];
  return {
    ...Object.fromEntries(
      [...paths, 'missing', '../x', '/etc', 'app/a.yaml'].map((path) => [
        `manifests of ${path}`,
        manifests(path),
      ]),
    ),
    'manifests of an unknown branch': manifests('app', { revision: 'nowhere' }),
    'manifests of an unknown commit': manifests('app', { revision: unknown }),
    'manifests of no repository': manifests('app', { repo: missing }),
    'manifests of an empty repository': manifests('app', { repo: empty, revision: 'HEAD' }),
    'manifests of a refused repository': manifests('app', { repo: { repo: `https://${REFUSED}/a/b` } }),
    'manifests of a repository that is no URL': manifests('app', { repo: { repo: 'nonsense' } }),
    'values that are missing': manifests('chart', { source: { helm: { valueFiles: ['no.yaml'] } } }),
    'values outside': manifests('chart', { source: { helm: { valueFiles: ['../../../../etc/passwd'] } } }),
    'values that are broken': manifests('chart', { source: { helm: { values: 'a: [' } } }),
    'values of an unknown source': manifests('chart', {
      source: { helm: { valueFiles: ['$ref/a.yaml'] } },
      refs: true,
    }),
    'two tools': manifests('app', { source: { helm: { values: 'a: 1' }, kustomize: { namePrefix: 'x' } } }),
    'a plugin that is missing': manifests('app', { source: { plugin: { name: 'nope' } } }),
    'no plugin that fits': manifests('app', { source: { plugin: {} } }),
    'a chart from a refused repository': chart(charts, '1.0.0'),
    'a range of versions from a refused repository': chart(charts, '1.*'),
    'an image from a refused registry': manifests('.', {
      repo: oci,
      revision: '1.0.0',
      source: { repoURL: oci.repo },
    }),
    'branches of no repository': (it) => it.listRefs({ repo: missing }),
    'applications of no repository': (it) => it.listApps({ repo: missing, revision: 'HEAD' }),
    'applications of an unknown branch': (it) => it.listApps({ repo, revision: 'nowhere' }),
    'details of a missing path': details({ path: 'missing' }),
    'details of a broken chart': details({ path: 'chart-broken' }),
    'details of a broken kustomization': details({ path: 'kustomize-broken' }),
    'details with values outside': details({ path: 'chart', helm: { valueFiles: ['../../../x'] } }),
    'metadata of a branch': (it) => it.getRevisionMetadata({ repo, revision: 'master' }),
    'metadata of an option': (it) => it.getRevisionMetadata({ repo, revision: '--output=x' }),
    'metadata of nothing': (it) => it.getRevisionMetadata({ repo, revision: '' }),
    'metadata of an unknown commit': (it) => it.getRevisionMetadata({ repo, revision: unknown }),
    'charts of a refused repository': (it) => it.getHelmCharts({ repo: charts }),
    'test of no repository': (it) => it.testRepository({ repo: missing }),
    'test of a refused repository': (it) => it.testRepository({ repo: charts }),
    'test of a refused registry': (it) => it.testRepository({ repo: oci }),
    'test of a refused registry for charts': (it) => it.testRepository({ repo: ociCharts }),
    'test of another type': (it) => it.testRepository({ repo: { ...charts, type: 'svn' } }),
    'revision of an unknown branch': (it) =>
      it.resolveRevision({
        repo,
        app: { metadata: {}, spec: { project: 'p', destination: {}, source: sourceOf({ path: 'app' }) } },
        ambiguousRevision: 'nowhere',
        sourceIndex: 0,
      }),
    'files of an unknown branch': (it) => it.getGitFiles({ repo, revision: 'nowhere', path: '*' }),
    'directories of an unknown branch': (it) => it.getGitDirectories({ repo, revision: 'nowhere' }),
  };
}

/** What each call fails with. Paths that differ in every run are replaced. */
async function failuresOf(service: RepoService, calls: Record<string, Call>, places: Record<string, string>) {
  const failures: Record<string, string> = {};
  for (const [name, call] of Object.entries(calls)) {
    const message = await call(service).then(() => 'none', errorMessage);
    failures[name] = Object.entries(places)
      .reduce((text, [place, path]) => text.replaceAll(path, place), message)
      // Both use directories of the system too, for downloads and for values.
      .replaceAll(/<temporary>\/[\w-]+|<system>\/helm\w+\/file-\d+/g, '<file>')
      .replace('--destination <path to cached source>', '--destination <file>')
      // Two processes write these lines, in any order.
      .replace(/(fatal: remote error: .*)\n(fatal: git upload-pack: .*)/, '$2\n$1');
  }
  return failures;
}

/** Starts the repo server of the original. It does not work without Redis. */
async function startOriginal(t: TestContext, directory: string, plugins: string): Promise<string> {
  const [port, metricsPort] = [await freePort(), await freePort()];
  const redis = await startRedis(t);
  const args = ['--disable-tls', '--client-ca-path', '', '--redis', redis.address];
  const child = spawn(ORIGINAL, [...args, '--port', `${port}`, '--metrics-port', `${metricsPort}`], {
    env: {
      PATH: process.env['PATH'],
      HOME: directory,
      TMPDIR: directory,
      ARGOCD_BINARY_NAME: 'argocd-repo-server',
      ARGOCD_GPG_ENABLED: 'false',
      ARGOCD_PLUGINSOCKFILEPATH: plugins,
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await until(
    async () => (await fetch(`http://127.0.0.1:${metricsPort}/healthz`).catch(() => ({ ok: false }))).ok,
  );
  return `127.0.0.1:${port}`;
}

const skip = missingTool('helm') || missingTool('kustomize');

test('requests that fail give the errors of the original', { skip }, async (t) => {
  const [repository, empty] = [new TestRepository(), new TestRepository()];
  repository.commit(FILES);
  const [plugins, temporary] = [temporaryDirectory(), temporaryDirectory()];
  const places = {
    '<repository>': repository.directory,
    '<plugins>': plugins,
    '<temporary>': temporary,
    '<system>': tmpdir(),
  };
  const calls = callsFor({ repo: repository.url }, { repo: empty.url });
  const failuresAt = async (address: string): Promise<Record<string, string>> => {
    const client = connectRepoServer({ address, tls: false });
    t.after(() => client.close());
    return failuresOf(client, calls, places);
  };

  if (process.env['RECORD'] === '1') {
    const failures = await failuresAt(await startOriginal(t, temporary, plugins));
    writeFileSync(FIXTURE, gzipSync(JSON.stringify(failures), { level: 9 }));
  }
  const service = await startRepoServer({ pluginSocketDirectory: plugins });
  const { address } = await startServer(t, repoServerHandlers(service));
  assert.deepEqual(await failuresAt(address), JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString()));
});

test('requests without a part that they need are refused', async (t) => {
  const service = await startRepoServer();
  const { address } = await startServer(t, repoServerHandlers(service));
  const client = connectRepoServer({ address, tls: false });
  t.after(() => client.close());
  const repo = { repo: `https://${REFUSED}/` };
  const app = { metadata: {}, spec: { project: 'p', destination: {} } };
  const applicationSource = { repoURL: repo.repo };
  // The original panics here, and its message is about a nil pointer.
  const incomplete: [missing: string, call: Promise<unknown>][] = [
    ['repo', client.generateManifest({ applicationSource } as never)],
    ['source', client.generateManifest({ repo } as never)],
    ['repo', client.listApps({} as never)],
    ['source', client.getAppDetails({ repo } as never)],
    ['repo', client.getAppDetails({ source: applicationSource } as never)],
    ['repo', client.getRevisionMetadata({ revision: 'a'.repeat(40) } as never)],
    ['repo', client.testRepository({} as never)],
    ['application', client.resolveRevision({ repo } as never)],
    ['repo', client.resolveRevision({ app } as never)],
  ];
  for (const [index, [missing, call]] of incomplete.entries())
    await assert.rejects(
      call,
      { code: 'INVALID_ARGUMENT', description: `must pass a valid ${missing}` },
      `call ${index}`,
    );
});
