/** What the repo server does beyond single answers: caches, limits, streams, signatures and shutdown. */
import { deepEqual, equal, match, notEqual, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { sleep } from '../../src/async.ts';
import { GpgKeyring } from '../../src/git/gpg.ts';
import { createLogger } from '../../src/log.ts';
import type { RepoMetrics } from '../../src/repo/index.ts';
import { manifestRequestParts, RepoServer, repoServerOptionsFromEnv } from '../../src/repo/index.ts';
import { packDirectory } from '../../src/repo/tar.ts';
import type {
  ManifestRequest,
  ManifestRequestWithFiles,
  ManifestResponse,
  UpdateRevisionForPathsRequest,
} from '../../src/repo/types.ts';
import { command, TestRepository, temporaryDirectory } from '../git/support.ts';
import { startRepoServer } from './service-support.ts';
import { createTar, missingTool } from './support.ts';

const configMap = (name: string): string =>
  `apiVersion: v1\nkind: ConfigMap\nmetadata: {name: ${name}}\ndata: {file: a}\n`;

/** Counts what a server does. */
class Counter implements RepoMetrics {
  /** Operations that had to work with files, which means that no result was cached. */
  uncached = 0;
  requests: string[] = [];
  failures: string[] = [];
  waits = 0;
  running = 0;
  gitRequest(operation: string): () => void {
    this.requests.push(operation);
    return () => {};
  }
  pendingRequest(): () => void {
    this.uncached++;
    this.running++;
    return () => void this.running--;
  }
  parallelismWait(): void {
    this.waits++;
  }
  gitFailure(operation: string): void {
    this.failures.push(operation);
  }
  ociRequest(operation: string): () => void {
    this.requests.push(`oci ${operation}`);
    return () => {};
  }
  ociFailure(operation: string): void {
    this.failures.push(`oci ${operation}`);
  }
}

const requestFor = (repository: TestRepository, more: Partial<ManifestRequest> = {}): ManifestRequest => ({
  repo: { repo: repository.url },
  revision: 'master',
  appName: 'my-app',
  applicationSource: { repoURL: repository.url, path: 'app' },
  ...more,
});

/** The names of the objects in an answer. */
const namesOf = ({ manifests = [] }: { manifests?: string[] }): string[] =>
  manifests.map((text) => JSON.parse(text).metadata.name);

test('manifests are generated once for each commit', async () => {
  const repository = new TestRepository();
  const first = repository.commit({ 'app/map.yaml': configMap('one') });
  const metrics = new Counter();
  const problems: string[] = [];
  const logger = createLogger({ level: 'warn', write: (line) => problems.push(line) });
  const server = await startRepoServer({ metrics, logger });
  const request = requestFor(repository);
  const answer = await server.generateManifest(request);
  deepEqual(namesOf(answer), ['one']);
  deepEqual(problems, []);
  deepEqual([answer.revision, answer.sourceType], [first, 'Directory']);
  deepEqual(metrics.requests, ['ls-remote', 'fetch']);
  deepEqual(await server.generateManifest(request), answer);
  deepEqual([metrics.uncached, metrics.requests.length], [1, 2]);

  // Other versions of the cluster are another key.
  await server.generateManifest({ ...request, kubeVersion: '1.30' });
  equal(metrics.uncached, 2);
  await server.generateManifest({ ...request, noCache: true });
  deepEqual([metrics.uncached, metrics.requests.length], [3, 3]);

  const second = repository.commit({ 'app/map.yaml': configMap('two') });
  equal((await server.generateManifest(request)).revision, first);
  const fresh = await server.generateManifest({ ...request, noRevisionCache: true });
  deepEqual([fresh.revision, namesOf(fresh)], [second, ['two']]);
  // The new commit is now the known one, and the manifests of the old one are still there.
  equal((await server.generateManifest(request)).revision, second);
  equal((await server.generateManifest({ ...request, revision: first })).revision, first);
  equal(metrics.uncached, 4);
});

test('requests for many revisions at the same time get their own files', async () => {
  const repository = new TestRepository();
  const commits = Array.from({ length: 6 }, (_, index) => {
    const files = {
      'app/map.yaml': configMap(`map-${index}`),
      [`app/only-${index}.yaml`]: configMap(`only-${index}`),
    };
    if (index > 0) rmSync(join(repository.directory, 'app', `only-${index - 1}.yaml`));
    return repository.commit(files);
  });
  const metrics = new Counter();
  const server = await startRepoServer({ metrics, parallelismLimit: 3 });
  const requests = Array.from({ length: 24 }, async (_, index) => {
    const which = index % commits.length;
    const request = requestFor(repository, { revision: commits[which] ?? '', appName: `app-${index}` });
    deepEqual(namesOf(await server.generateManifest(request)), [`map-${which}`, `only-${which}`]);
  });
  await Promise.all(requests);
  equal(metrics.waits, 24);
  equal(metrics.running, 0);
  equal(metrics.requests.filter((name) => name === 'ls-remote').length, 0);
});

test('a source that cannot be rendered is not tried again and again', async () => {
  const repository = new TestRepository();
  repository.commit({ 'app/map.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: [' });
  const metrics = new Counter();
  const server = await startRepoServer({ metrics, pause: { afterFailures: 2, minutes: 0, requests: 1 } });
  const request = requestFor(repository);
  const isCached: boolean[] = [];
  for (let count = 0; count < 6; count++) {
    const error = await server.generateManifest(request).then(
      () => 'no error',
      (reason: unknown) => String(reason),
    );
    match(error, /failed to unmarshal manifest/i);
    isCached.push(error.includes('Manifest generation error (cached)'));
  }
  deepEqual(isCached, [false, false, true, false, false, true]);
  equal(metrics.uncached, 4);
});

test('manifests stay valid when only other files change', async () => {
  const repository = new TestRepository();
  const synced = repository.commit({ 'app/map.yaml': configMap('one'), 'other/map.yaml': configMap('two') });
  const metrics = new Counter();
  const server = await startRepoServer({ metrics });
  const request = requestFor(repository, { revision: synced });
  const { manifests } = await server.generateManifest(request);
  const { revision: _, ...common } = request;
  const update: UpdateRevisionForPathsRequest = { ...common, syncedRevision: synced, paths: ['app'] };

  const unrelated = repository.commit({ 'other/map.yaml': configMap('three') });
  const moved = await server.updateRevisionForPaths({ ...update, revision: 'master', noRevisionCache: true });
  deepEqual(moved, { changes: false, revision: unrelated });
  metrics.uncached = 0;
  deepEqual(await server.generateManifest({ ...request, revision: unrelated }), {
    commands: [],
    manifests,
    revision: unrelated,
    sourceType: 'Directory',
  });
  equal(metrics.uncached, 0);

  const relevant = repository.commit({ 'app/map.yaml': configMap('four') });
  const changed = await server.updateRevisionForPaths({ ...update, revision: relevant });
  deepEqual(changed, { changes: true, revision: relevant });
  deepEqual(namesOf(await server.generateManifest({ ...request, revision: relevant })), ['four']);
});

test('manifests stay valid when other files change next to the value files', {
  skip: missingTool('helm'),
}, async () => {
  const chart = new TestRepository();
  const template = `${configMap('"{{ .Values.name }}"')}`;
  const commit = chart.commit({
    'app/Chart.yaml': 'apiVersion: v2\nname: guestbook\nversion: 1.0.0\n',
    'app/templates/map.yaml': template,
  });
  const values = new TestRepository();
  const synced = values.commit({ 'values.yaml': 'name: one\n', 'other.txt': 'a' });
  const target = (TargetRevision: string) => ({
    $values: { Repo: { repo: values.url }, TargetRevision, Chart: '' },
  });
  const metrics = new Counter();
  const server = await startRepoServer({ metrics });
  const source = { repoURL: chart.url, path: 'app', helm: { valueFiles: ['$values/values.yaml'] } };
  const request = requestFor(chart, {
    revision: commit,
    applicationSource: source,
    hasMultipleSources: true,
    refSources: target(synced),
  });
  deepEqual(namesOf(await server.generateManifest(request)), ['one']);
  const unrelated = values.commit({ 'other.txt': 'b' });
  const update = {
    ...request,
    syncedRevision: commit,
    syncedRefSources: target(synced),
    paths: ['app', 'values.yaml'],
  };
  const same = await server.updateRevisionForPaths({ ...update, refSources: target(unrelated) });
  deepEqual(same, { changes: false, revision: commit });
  metrics.uncached = 0;
  deepEqual(namesOf(await server.generateManifest({ ...request, refSources: target(unrelated) })), ['one']);
  equal(metrics.uncached, 0);
  const relevant = values.commit({ 'values.yaml': 'name: two\n' });
  const changed = await server.updateRevisionForPaths({ ...update, refSources: target(relevant) });
  equal(changed.changes, true);
  deepEqual(namesOf(await server.generateManifest({ ...request, refSources: target(relevant) })), ['two']);
});

test('files of the caller', async () => {
  const directory = temporaryDirectory();
  mkdirSync(join(directory, 'app'));
  writeFileSync(join(directory, 'app', 'map.yaml'), configMap('local'));
  const server = await startRepoServer({ limits: { streamedArchive: 5000, streamedFiles: 20_000 } });
  const request: ManifestRequest = {
    repo: { repo: 'https://git.example.com/guestbook' },
    appName: 'my-app',
    applicationSource: { repoURL: 'https://git.example.com/guestbook', path: 'app' },
  };
  const archive = await packDirectory(directory);
  after(() => archive.close());
  const answer = await server.generateManifestWithFiles(manifestRequestParts(request, archive));
  deepEqual(namesOf(answer), ['local']);

  let isEnded = false;
  async function* send(...parts: ManifestRequestWithFiles[]): AsyncGenerator<ManifestRequestWithFiles> {
    try {
      yield* parts;
    } finally {
      isEnded = true;
    }
  }
  const metadata = { checksum: archive.checksum, size: archive.size };
  const chunk = { chunk: readFileSync(archive.path) };
  const fails = async (parts: ManifestRequestWithFiles[], message: RegExp): Promise<void> => {
    isEnded = false;
    await rejects(server.generateManifestWithFiles(send(...parts)), message);
    ok(isEnded);
  };
  const invalid = 'error receiving manifest file stream: ';
  await fails([], new RegExp(`${invalid}failed to receive header: EOF`));
  await fails([{ metadata }], new RegExp(`${invalid}error getting stream request: request is nil`));
  await fails(
    [{ request }, { request }],
    new RegExp(`${invalid}error getting stream metadata: metadata is nil`),
  );
  await fails([{ request }, { metadata }, { request }], /stream request chunk is nil/);
  await fails(
    [{ request }, { metadata: { checksum: 'abc' } }, { chunk }],
    /checksum validation error: calc \w+ sent abc/,
  );
  await fails([{ request }, { metadata }], /checksum validation error/);
  await fails(
    [{ request }, { metadata }, { chunk: { chunk: Buffer.alloc(6000) } }],
    /exceeded max size of 5000 bytes/,
  );

  const packed = async (content: string): Promise<ManifestRequestWithFiles[]> => {
    const place = temporaryDirectory();
    writeFileSync(join(place, 'big.yaml'), content);
    const files = await packDirectory(place);
    const parts: ManifestRequestWithFiles[] = [];
    for await (const part of manifestRequestParts(request, files)) parts.push(part);
    await files.close();
    return parts;
  };
  await fails(await packed('a'.repeat(30_000)), /error decompressing tgz file: .*unexpected EOF/);
  await fails(await packed('a: b'), /app: app path does not exist/);
  equal(readdirSync(tmpdir()).filter((name) => name.startsWith('argocd-stream-')).length, 0);
});

test('files of the caller cannot leave their directory', async () => {
  const server = await startRepoServer();
  const request: ManifestRequest = {
    repo: { repo: 'https://git.example.com/guestbook' },
    appName: 'my-app',
    applicationSource: { repoURL: 'https://git.example.com/guestbook', path: '.' },
  };
  const sendTar = async (...entries: Parameters<typeof createTar>): Promise<ManifestResponse> => {
    const chunk = gzipSync(createTar(...entries));
    const checksum = createHash('sha256').update(chunk).digest('hex');
    async function* parts(): AsyncGenerator<ManifestRequestWithFiles> {
      yield { request };
      yield { metadata: { checksum } };
      yield { chunk: { chunk } };
    }
    return server.generateManifestWithFiles(parts());
  };
  await rejects(sendTar({ name: '../escaped.yaml', content: configMap('a') }), /illegal filepath|escapes/);
  await rejects(sendTar({ name: 'link.yaml', type: '2', target: '../../etc/passwd' }), /escapes/);
  // The target counts from the directory, where it does not exist.
  deepEqual(namesOf(await sendTar({ name: 'link.yaml', type: '2', target: '/etc/passwd' })), []);
});

test('plugins are listed by their sockets', async () => {
  const pluginSocketDirectory = mkdtempSync(join(tmpdir(), 'plugins-'));
  after(() => rmSync(pluginSocketDirectory, { recursive: true, force: true }));
  for (const name of ['first-v1.0.sock', 'second.sock']) {
    const socket = createServer().listen(join(pluginSocketDirectory, name));
    after(() => socket.close());
    await new Promise((resolve) => socket.once('listening', resolve));
  }
  writeFileSync(join(pluginSocketDirectory, 'file.txt'), '');
  const server = await startRepoServer({ pluginSocketDirectory });
  deepEqual(await server.listPlugins(), { items: [{ name: 'first-v1.0' }, { name: 'second' }] });
  const other = await startRepoServer();
  await rejects(other.listPlugins(), /failed to get plugins from dir \/nonexistent, error=/);
});

test('signatures are checked with the keys of a directory', async () => {
  // The path of the socket of the agent has a small length limit.
  const [home, own] = [mkdtempSync(join(tmpdir(), 'gpg-')), mkdtempSync(join(tmpdir(), 'gpg-'))];
  const signer = new GpgKeyring(own);
  after(async () => {
    await signer.close();
    for (const path of [home, own]) rmSync(path, { recursive: true, force: true });
  });
  await signer.initialize();
  const recipe =
    'Key-Type: RSA\nKey-Length: 2048\nName-Real: Jane\nName-Email: jane@example.com\nExpire-Date: 0\n%no-protection\n%commit\n';
  command('/', 'gpg', ['--homedir', own, '--batch', '--generate-key'], { input: recipe });
  const list = command('/', 'gpg', ['--homedir', own, '--list-keys', '--with-colons', 'jane@example.com']);
  const key = /^pub:(?:[^:]*:){3}([^:]+)/m.exec(list)?.[1] ?? '';
  const keysDirectory = temporaryDirectory();
  const armored = command('/', 'gpg', ['--homedir', own, '--armor', '--export', key]);

  const repository = new TestRepository();
  const unsigned = repository.commit({ 'app/map.yaml': configMap('one') });
  command(
    repository.directory,
    'git',
    ['commit', '--quiet', '--allow-empty', '-m', 'signed', `--gpg-sign=${key}`],
    {
      env: {
        GNUPGHOME: own,
        GIT_COMMITTER_NAME: 'Jane',
        GIT_COMMITTER_EMAIL: 'jane@example.com',
        GIT_AUTHOR_NAME: 'Jane',
        GIT_AUTHOR_EMAIL: 'jane@example.com',
      },
    },
  );
  const signed = repository.git('rev-parse', 'HEAD');

  const server = await startRepoServer({ gpg: { home, keysDirectory } });
  const sourceIntegrity = {
    git: { policies: [{ repos: [{ url: '*' }], gpg: { mode: 'head', keys: [key] } }] },
  };
  const problemsAt = async (revision: string): Promise<string[]> => {
    const request = requestFor(repository, { revision, sourceIntegrity, noCache: true });
    const { sourceIntegrityResult } = await server.generateManifest(request);
    ok(sourceIntegrityResult);
    return (sourceIntegrityResult.Checks ?? []).flatMap(({ Problems }) => Problems ?? []);
  };
  const problemsWithoutKey = await problemsAt(signed);
  equal(problemsWithoutKey.length, 1);
  match(problemsWithoutKey[0] ?? '', /signed with key not in keyring/);
  writeFileSync(join(keysDirectory, key), armored);
  for (let tries = 0; tries < 50 && (await problemsAt(signed)).length > 0; tries++) await sleep(100);
  deepEqual(await problemsAt(signed), []);
  match((await problemsAt(unsigned))[0] ?? '', /unsigned/);
  const { signatureInfo } = await server.getRevisionMetadata({
    repo: { repo: repository.url },
    revision: signed,
    sourceIntegrity,
  });
  match(signatureInfo ?? '', /^Good signature from Jane <jane@example.com> key /);
});

test('operations can be stopped, and closing ends all of them', async () => {
  const repository = new TestRepository();
  const commit = repository.commit({ 'app/map.yaml': configMap('one') });
  const before = new Set(readdirSync(tmpdir()));
  const server = await RepoServer.start({ pluginSocketDirectory: '/nonexistent' });
  const isOurs = (name: string): boolean => name.startsWith('argocd-repo-') && !before.has(name);
  const created = readdirSync(tmpdir()).filter(isOurs);
  equal(created.length > 0, true);
  const request = requestFor(repository);
  await rejects(server.generateManifest(request, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  const running = [
    server.generateManifest(request),
    server.generateManifest({ ...request, revision: commit }),
    server.listRefs({ repo: { repo: repository.url } }),
    server.getRevisionMetadata({ repo: { repo: repository.url }, revision: commit }),
  ].map((operation) => operation.catch((error: { code?: string }) => error.code));
  const closing = server.close();
  await rejects(server.generateManifest(request), { code: 'UNAVAILABLE' });
  await closing;
  await server.close();
  for (const result of await Promise.all(running)) if (typeof result === 'string') equal(result, 'ABORTED');
  for (const name of created) equal(existsSync(join(tmpdir(), name)), false, name);
});

test('clones are used again after a restart', async () => {
  const repository = new TestRepository();
  const commit = repository.commit({ 'app/map.yaml': configMap('one') });
  const rootDirectory = join(temporaryDirectory(), 'clones');
  const request = requestFor(repository, { revision: commit });
  const first = await startRepoServer({ rootDirectory });
  await first.generateManifest(request);
  await first.close();
  const list = (): string[] => {
    // Only its owner may enter the directory, and nobody may list it.
    chmodSync(rootDirectory, 0o700);
    return readdirSync(rootDirectory);
  };
  const clones = list();
  equal(clones.length, 1);
  mkdirSync(join(rootDirectory, 'packages-left-over'));
  const metrics = new Counter();
  const second = await startRepoServer({ rootDirectory, metrics });
  equal(existsSync(join(rootDirectory, 'packages-left-over')), false);
  deepEqual(namesOf(await second.generateManifest(request)), ['one']);
  deepEqual(metrics.requests, []);
  await second.close();
  deepEqual(list(), clones);
  // So that the test can delete it.
  for (const name of clones) chmodSync(join(rootDirectory, name), 0o700);
});

test('errors do not tell where files are', async () => {
  const repository = new TestRepository();
  repository.commit({ 'app/map.yaml': configMap('one'), 'file.txt': '' });
  const server = await startRepoServer();
  const request = requestFor(repository, {
    applicationSource: { repoURL: repository.url, path: 'app', helm: { valueFiles: ['missing.yaml'] } },
  });
  const error = await server.generateManifest(request).then(String, String);
  notEqual(error, '');
  equal(/argocd-repo-/.test(error), false, error);
});

test('settings from the environment', () => {
  const { env: _, trust: __, ...defaults } = repoServerOptionsFromEnv({ ARGOCD_GPG_ENABLED: 'false' });
  deepEqual(defaults, {
    repoCacheExpirationMs: 86_400_000,
    revisionCacheExpirationMs: 180_000,
    revisionCacheLockTimeoutMs: 10_000,
    pause: { afterFailures: 3, minutes: 60, requests: 0 },
    parallelismLimit: 0,
    gitListLimit: 0,
    limits: {
      directoryManifests: 10e6,
      streamedArchive: 100e6,
      streamedFiles: 1e9,
      helmChart: 1e9,
      helmIndex: 1e9,
      ociImage: 1e9,
    },
    includeHiddenDirectories: false,
    allowOutOfBoundsSymlinks: false,
    submodules: true,
    builtInGitConfig: true,
    pluginSocketDirectory: '/home/argocd/cmp-server/plugins',
    pluginTarExclusions: [],
    pluginUsesGeneratePaths: false,
  });
  const changed = repoServerOptionsFromEnv({
    ARGOCD_REPO_SERVER_PARALLELISM_LIMIT: '7',
    ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT: '4',
    ARGOCD_REPO_SERVER_DISABLE_HELM_MANIFEST_MAX_EXTRACTED_SIZE: 'true',
    ARGOCD_REPO_SERVER_STREAMED_MANIFEST_MAX_TAR_SIZE: '1Mi',
    ARGOCD_REPO_SERVER_PLUGIN_TAR_EXCLUSIONS: '.git;*.png',
    ARGOCD_REPO_SERVER_OCI_LAYER_MEDIA_TYPES: 'a/b, c/d',
    ARGOCD_REPO_CACHE_EXPIRATION: '1h',
    ARGOCD_GPG_ENABLED: 'true',
    ARGOCD_GNUPGHOME: '/keys',
  });
  equal(changed.parallelismLimit, 7);
  equal(changed.gitListLimit, 4);
  equal(changed.limits?.helmChart, Number.POSITIVE_INFINITY);
  equal(changed.limits?.streamedArchive, 1_048_576);
  deepEqual(changed.pluginTarExclusions, ['.git', '*.png']);
  deepEqual(changed.ociLayerMediaTypes, ['a/b', 'c/d']);
  equal(changed.repoCacheExpirationMs, 3_600_000);
  deepEqual(changed.gpg, { home: '/keys', keysDirectory: '/app/config/gpg/source' });
});
