/** What the clones of a repo server remember. */
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GitClient } from '../../src/git/client.ts';
import { GitRepositories, type GitRepositoriesOptions } from '../../src/repo/git-repositories.ts';
import { temporaryDirectory } from '../git/support.ts';

test('links are searched once for a commit, and again without the cache', async () => {
  const repositories = new GitRepositories({ root: '/nowhere' } as GitRepositoriesOptions);
  const clone = { root: temporaryDirectory() } as GitClient;
  const find = (commit: string, noCache = false): Promise<string | undefined> =>
    repositories.escapingLink(clone, commit, noCache);
  assert.equal(await find('one'), undefined);
  symlinkSync('/etc/passwd', join(clone.root, 'link.yaml'));
  assert.equal(await find('one'), undefined);
  assert.equal(await find('two'), 'link.yaml');
  assert.deepEqual(await Promise.all([find('one', true), find('one', true), find('one')]), [
    'link.yaml',
    'link.yaml',
    'link.yaml',
  ]);
  assert.equal(await find('one'), 'link.yaml');
});

test('a search that fails is tried again', async () => {
  const repositories = new GitRepositories({ root: '/nowhere' } as GitRepositoriesOptions);
  const missing = { root: join(temporaryDirectory(), 'missing') } as GitClient;
  for (const _attempt of [1, 2])
    await assert.rejects(repositories.escapingLink(missing, 'one', false), /no such file or directory/);
  const found = { root: missing.root } as GitClient;
  symlinkSync(temporaryDirectory(), found.root);
  assert.equal(await repositories.escapingLink(found, 'one', false), undefined);
});
