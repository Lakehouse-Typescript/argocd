/** The repo server as a service of its own: other programs get the same answers and errors over the network. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import { isObject } from '../../src/json/index.ts';
import {
  connectRepoServer,
  manifestRequestParts,
  packDirectory,
  type RepoService,
  repoServerHandlers,
} from '../../src/repo/index.ts';
import { withRpcErrors } from '../../src/rpc/index.ts';
import { TestRepository } from '../git/support.ts';
import { startServer } from '../rpc/support.ts';
import { startRepoServer } from './service-support.ts';

/** Messages have no empty lists, and one side has a `Buffer` where the other has a `Uint8Array`. */
function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString();
  if (!isObject(value)) return value;
  const entries = Object.entries(value).filter(([, item]) => !Array.isArray(item) || item.length > 0);
  return Object.fromEntries(entries.map(([key, item]) => [key, plain(item)]));
}

const outcome = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (value) => ({ value: plain(value) }),
    (error: unknown) => ({ error: errorMessage(error) }),
  );

test('a remote repo server answers and fails like one in this process', async (t) => {
  const manifest = '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"a"}}\n';
  const repository = new TestRepository();
  repository.commit({ 'app/a.json': manifest, 'broken/a.yaml': 'apiVersion: v1\nkind: a\nmetadata: [' });
  const service = await startRepoServer();
  const { address } = await startServer(t, repoServerHandlers(service));
  const remote = connectRepoServer({ address, tls: false });
  t.after(() => remote.close());
  const local = withRpcErrors(service);

  const repo = { repo: repository.url };
  const source = (path: string) => ({ repoURL: repo.repo, path });
  const manifests = (path: string) => ({
    repo,
    revision: 'master',
    appName: 'a',
    applicationSource: source(path),
  });
  const archive = await packDirectory(repository.directory);
  t.after(() => archive.close());
  const calls: Record<string, (it: RepoService) => Promise<unknown>> = {
    manifests: (it) => it.generateManifest(manifests('app')),
    'a broken source': (it) => it.generateManifest({ ...manifests('broken'), noCache: true }),
    'the same from the cache': (it) => it.generateManifest(manifests('broken')),
    'a missing path': (it) => it.generateManifest(manifests('missing')),
    'local files': (it) => it.generateManifestWithFiles(manifestRequestParts(manifests('app'), archive)),
    branches: (it) => it.listRefs({ repo }),
    'an unknown revision': (it) => it.getRevisionMetadata({ repo, revision: 'nowhere' }),
    files: (it) => it.getGitFiles({ repo, revision: 'master', path: '**/*.json' }),
    'missing plugins': (it) => it.listPlugins(),
  };
  await assert.rejects(local.generateManifest(manifests('broken')));
  for (const [name, call] of Object.entries(calls)) {
    const [expected, actual] = [await outcome(call(local)), await outcome(call(remote))];
    assert.deepEqual(actual, expected, name);
    const hasFailed = /broken|cache|missing|unknown/.test(name);
    assert.match(
      JSON.stringify(expected),
      hasFailed ? /^\{"error":"rpc error: code = / : /^\{"value":/,
      name,
    );
  }

  // Clients would retry some codes, and users see them.
  const failures: [call: string, message: string][] = [
    ['a missing path', 'rpc error: code = Unknown desc = missing: app path does not exist'],
    ['a broken source', 'rpc error: code = FailedPrecondition desc = Failed to unmarshal "a.yaml": '],
  ];
  for (const [name, message] of failures) {
    const failure = await calls[name]?.(remote).catch(errorMessage);
    assert.equal(String(failure).slice(0, message.length), message);
  }

  await assert.rejects(remote.listRefs({ repo }, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
});
