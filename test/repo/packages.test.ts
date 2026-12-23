/** The cache for charts and images on disk. */
import { deepEqual, equal, rejects } from 'node:assert/strict';
import { readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { onlyEntry, PackageCache } from '../../src/repo/packages.ts';
import { temporaryDirectory } from '../git/support.ts';

/** Uses a package, and counts how often it is downloaded. */
class Packages {
  downloads = 0;
  readonly cache: PackageCache;

  constructor(cache: PackageCache) {
    this.cache = cache;
  }

  use<T>(key: string, work: (directory: string) => Promise<T>): Promise<T> {
    const download = async (directory: string): Promise<void> => {
      this.downloads++;
      await sleep(5);
      writeFileSync(join(directory, 'package'), `${key} ${this.downloads}`);
    };
    return this.cache.use(key, download, work);
  }

  read(key: string): Promise<string> {
    return this.use(key, async (directory) => readFileSync(join(directory, 'package'), 'utf8'));
  }
}

test('packages are downloaded once', async () => {
  const packages = new Packages(await PackageCache.create(temporaryDirectory()));
  deepEqual(await Promise.all(['a', 'a', 'a'].map((key) => packages.read(key))), ['a 1', 'a 1', 'a 1']);
  equal(await packages.read('../../b'), '../../b 2');
  equal(readdirSync(packages.cache.root).length, 2);
  await packages.cache.remove('a');
  await packages.cache.remove('unknown');
  equal(await packages.read('a'), 'a 3');
  await packages.cache.close();
});

test('old packages are downloaded again', async () => {
  const packages = new Packages(await PackageCache.create(temporaryDirectory(), 60_000));
  await packages.read('a');
  equal(await packages.read('a'), 'a 1');
  const old = new Date(Date.now() - 61_000);
  await packages.use('a', async (directory) => utimesSync(directory, old, old));
  equal(await packages.read('a'), 'a 2');
});

test('a package is not deleted while it is used', async () => {
  const packages = new Packages(await PackageCache.create(temporaryDirectory()));
  let isRemoved = false;
  let removing: Promise<void> | undefined;
  await packages.use('a', async (directory) => {
    removing = packages.cache.remove('a').then(() => {
      isRemoved = true;
    });
    await sleep(20);
    equal(isRemoved, false);
    equal(readdirSync(directory).length, 1);
  });
  await removing;
  equal(isRemoved, true);
});

test('a failed download leaves nothing', async () => {
  const root = temporaryDirectory();
  const cache = await PackageCache.create(root);
  const fail = async (directory: string): Promise<void> => {
    writeFileSync(join(directory, 'part'), '');
    throw new Error('connection lost');
  };
  await rejects(
    cache.use('a', fail, async () => 'used'),
    /connection lost/,
  );
  deepEqual(readdirSync(cache.root), []);
  await cache.close();
  deepEqual(readdirSync(root), []);
  await rejects(PackageCache.create('/nonexistent'), /no such file or directory/);
});

test('archives with one entry', () => {
  equal(onlyEntry(['a'], 'layer'), 'a');
  for (const entries of [[], ['a', 'b']]) {
    let message = '';
    try {
      onlyEntry(entries, 'layer');
    } catch (error) {
      message = String(error);
    }
    equal(message, `ArgoError: expected 1 layer, found ${entries.length}`);
  }
});
