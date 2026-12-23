/** Port of the original's reposerver/cache/cache_test.go and the tests for cached errors in repository_test.go. */
import { deepEqual, equal, notEqual, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { cachedReferences } from '../../src/git/refs.ts';
import { silentLogger } from '../../src/log.ts';
import { MemoryCache } from '../../src/repo/cache.ts';
import { ManifestCache } from '../../src/repo/manifest-cache.ts';
import { cacheKeys, type ManifestKeySource, manifestKey, RepoCache } from '../../src/repo/repo-cache.ts';

const NO_REFERENCES = new Map<string, string>();
const NO_FAILURES = {
  mostRecentError: '',
  firstFailureTimestamp: 0,
  numberOfConsecutiveFailures: 0,
  numberOfCachedResponsesReturned: 0,
};
const source = { repoURL: 'https://git.example.com/guestbook', path: 'app', targetRevision: 'master' };

test('the memory cache expires entries and drops the oldest ones', async () => {
  const cache = new MemoryCache(20);
  await cache.set('a', '12345', 60_000);
  await cache.set('b', '12345', 60_000);
  await cache.get('a');
  await cache.set('c', '1234567890', 60_000);
  deepEqual(
    [await cache.get('a'), await cache.get('b'), await cache.get('c')],
    ['12345', undefined, '1234567890'],
  );
  await cache.set('a', 'x', 1);
  await sleep(5);
  equal(await cache.get('a'), undefined);
  await cache.set('huge', 'x'.repeat(100), 60_000);
  equal(await cache.get('huge'), undefined);
  await cache.setIfAbsent('lock', 'one', 5);
  await cache.setIfAbsent('lock', 'two', 60_000);
  equal(await cache.get('lock'), 'one');
  await sleep(10);
  await cache.setIfAbsent('lock', 'two', 60_000);
  equal(await cache.get('lock'), 'two');
  equal(await cache.rename('lock', 'moved', 60_000), true);
  equal(await cache.rename('lock', 'moved', 60_000), false);
  equal(await cache.get('moved'), 'two');
});

test('manifest keys depend on everything that changes manifests', () => {
  const request: ManifestKeySource = {
    applicationSource: source,
    refSources: {
      $values: { Repo: { repo: 'https://git.example.com/values' }, TargetRevision: 'master', Chart: '' },
    },
    kubeVersion: '1.30',
    apiVersions: ['v1', 'apps/v1'],
    namespace: 'guestbook',
    trackingMethod: 'label',
    appLabelKey: 'app.kubernetes.io/instance',
    appName: 'my-app',
    installationID: 'one',
  };
  const references = new Map([['git.example.com/values', 'abc']]);
  const key = manifestKey(request, 'commit', references);
  const same: Partial<ManifestKeySource>[] = [
    { apiVersions: ['apps/v1', 'v1'] },
    // The commits stand for these.
    { applicationSource: { ...source, repoURL: 'https://git.example.com/moved', targetRevision: 'v1' } },
    {
      refSources: {
        $values: { Repo: { repo: 'https://git.example.com/values' }, TargetRevision: 'v1', Chart: '' },
      },
    },
    { trackingMethod: '' },
  ];
  for (const change of same) equal(manifestKey({ ...request, ...change }, 'commit', references), key);
  const others: Partial<ManifestKeySource>[] = [
    { applicationSource: { ...source, path: 'other' } },
    { applicationSource: { ...source, helm: { values: 'a: b' } } },
    { refSources: {} },
    { kubeVersion: '1.31' },
    { apiVersions: ['v1'] },
    { namespace: 'other' },
    { trackingMethod: 'annotation' },
    { appLabelKey: 'other' },
    { appName: 'other' },
    { installationID: 'two' },
    { sourceIntegrity: { git: { policies: [] } } },
  ];
  for (const change of others) notEqual(manifestKey({ ...request, ...change }, 'commit', references), key);
  notEqual(manifestKey(request, 'other', references), key);
  notEqual(manifestKey(request, 'commit', new Map([['git.example.com/values', 'def']])), key);
  const chart = { ...request, applicationSource: { ...source, chart: 'guestbook' } };
  const moved = {
    ...chart,
    applicationSource: { ...chart.applicationSource, repoURL: 'https://charts.example.com' },
  };
  notEqual(manifestKey(chart, 'commit', references), manifestKey(moved, 'commit', references));
  const details = (context: unknown): string =>
    cacheKeys.appDetails(source, {}, 'commit', NO_REFERENCES, context);
  notEqual(details('one'), details('two'));
});

test('damaged manifests are deleted, and the revision is the one that was asked for', async () => {
  const store = new MemoryCache();
  const cache = new RepoCache(store);
  const entry = { ...NO_FAILURES, manifestResponse: { manifests: ['{}'], revision: 'old' } };
  await cache.setManifests('key', entry);
  equal((await cache.getManifests('key', 'new'))?.manifestResponse?.revision, 'new');
  const text = (await store.get('key')) ?? '';
  for (const damaged of [
    text.replace('{}', '[]'),
    '{}',
    'null',
    'no json',
    text.replace(/"hash":"[^"]*"/, '"hash":""'),
  ]) {
    await store.set('key', damaged, 60_000);
    equal(await cache.getManifests('key', 'new'), undefined, damaged);
  }
  await cache.setManifests('empty', NO_FAILURES);
  equal(await cache.getManifests('empty', 'new'), undefined);
  equal(await store.get('empty'), undefined);
});

test('files are stored with their bytes', async () => {
  const cache = new RepoCache(new MemoryCache());
  const files = { 'a/b.bin': new Uint8Array([0, 255, 128]), __proto__file: new Uint8Array() };
  await cache.rememberFiles('files', files);
  deepEqual(await cache.recallFiles('files'), files);
  equal(await cache.recallFiles('missing'), undefined);
});

test('a store that fails only costs time', async () => {
  const fail = async (): Promise<never> => Promise.reject(new Error('no connection'));
  const cache = new RepoCache({ get: fail, set: fail, setIfAbsent: fail, delete: fail, rename: fail });
  equal(await cache.recall('key'), undefined);
  await cache.remember('key', 1);
  const manifests = new ManifestCache(cache, { afterFailures: 3, minutes: 60, requests: 0 }, silentLogger);
  equal(await manifests.find('key', 'commit', true), undefined);
  await manifests.store('key', {});
  // But an error that cannot be counted would never stop the attempts.
  await rejects(manifests.recordFailure('key', 'commit', new Error('failed')), /no connection/);
});

test('one request lists references while others wait', async () => {
  const cache = new RepoCache(new MemoryCache(), { lockTimeoutMs: 1000 });
  const references = [
    { name: 'refs/heads/master', hash: 'a'.repeat(40) },
    { name: 'HEAD', target: 'refs/heads/master' },
  ];
  let calls = 0;
  const list = async (fail = false): Promise<typeof references> => {
    calls++;
    await sleep(20);
    if (fail) throw new Error('failed');
    return references;
  };
  const url = 'https://git.example.com/guestbook';
  const ask = (useCache = true, fail = false) => cachedReferences(url, { cache, useCache }, () => list(fail));
  const answers = await Promise.all([ask(), ask(), ask()]);
  for (const answer of answers) deepEqual(answer, references);
  equal(calls, 1);
  deepEqual(await ask(false), references);
  equal(calls, 2);
  // A failure gives the lock back at once.
  const other = new RepoCache(new MemoryCache(), { lockTimeoutMs: 60_000 });
  const failing = cachedReferences(url, { cache: other, useCache: true }, () => list(true));
  await rejects(failing, /failed/);
  deepEqual(await other.get(url), {});
  // Only the owner of a lock removes it.
  await other.lock(url, 'mine');
  await other.lock(url, 'theirs');
  await other.unlock(url, 'theirs');
  deepEqual(await other.get(url), { lockId: 'mine' });
  await other.unlock(url, 'mine');
  deepEqual(await other.get(url), {});
});

test('waiting for references ends after the time limit', async () => {
  const cache = new RepoCache(new MemoryCache(), { lockTimeoutMs: 50 });
  await cache.lock('url', 'somebody who never finishes');
  equal(
    (await cachedReferences('url', { cache, useCache: true }, async () => [{ name: 'a', hash: 'b' }])).length,
    1,
  );
});

test('a number of answers from the cache follow after some failures', async () => {
  for (const [afterFailures, requests, total] of [
    [2, 4, 10],
    [3, 5, 10],
    [1, 2, 5],
  ] as const) {
    const cache = new RepoCache(new MemoryCache());
    const manifests = new ManifestCache(cache, { afterFailures, minutes: 0, requests }, silentLogger);
    for (let request = 0; request < total; request++) {
      const step = request % (afterFailures + requests);
      if (step < afterFailures) {
        equal(await manifests.find('key', 'commit', true), undefined);
        await manifests.recordFailure('key', 'commit', new Error('bad chart'));
      } else {
        const paused = /^ArgoError: Manifest generation error \(cached\): bad chart$/;
        // Only the first look of a request counts.
        await rejects(manifests.find('key', 'commit', false), paused);
        await rejects(manifests.find('key', 'commit', true), paused);
      }
      const entry = await cache.getManifests('key', 'commit');
      equal(entry?.numberOfConsecutiveFailures, Math.min(step + 1, afterFailures));
      equal(entry?.numberOfCachedResponsesReturned, Math.max(0, step - afterFailures + 1));
    }
  }
});

test('a pause ends after some minutes', async () => {
  for (const [afterFailures, minutes] of [
    [2, 5],
    [3, 7],
    [1, 2],
  ] as const) {
    let now = Date.UTC(2024, 0, 1);
    const cache = new RepoCache(new MemoryCache());
    const manifests = new ManifestCache(
      cache,
      { afterFailures, minutes, requests: 0 },
      silentLogger,
      () => now,
    );
    for (let round = 0; round < 2; round++) {
      for (let attempt = 0; attempt < afterFailures; attempt++) {
        equal(await manifests.find('key', 'commit', true), undefined);
        await manifests.recordFailure('key', 'commit', new Error('failed'));
      }
      now += minutes * 60_000 - 1000;
      await rejects(manifests.find('key', 'commit', true), /cached/);
      now += 1000;
    }
  }
});

test('a success ends counting, and counting can be turned off', async () => {
  const cache = new RepoCache(new MemoryCache());
  const manifests = new ManifestCache(cache, { afterFailures: 2, minutes: 0, requests: 0 }, silentLogger);
  await manifests.recordFailure('key', 'commit', new Error('failed'));
  await manifests.store('key', { manifests: ['{}'] });
  deepEqual(await manifests.find('key', 'commit', true), { manifests: ['{}'], revision: 'commit' });
  await manifests.recordFailure('key', 'commit', new Error('failed'));
  equal(await manifests.find('key', 'commit', true), undefined);
  const never = new ManifestCache(cache, { afterFailures: 0, minutes: 60, requests: 0 }, silentLogger);
  for (let count = 0; count < 5; count++) await never.recordFailure('other', 'commit', new Error('failed'));
  equal(await never.find('other', 'commit', true), undefined);
});
