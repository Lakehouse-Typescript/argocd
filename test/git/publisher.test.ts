/** Ported from the tests of the writing operations in `util/git/client_test.go`. */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { GitClient } from '../../src/git/client.ts';
import { GitPublisher, isNoteConflict } from '../../src/git/publisher.ts';
import { command, TestRepository, temporaryDirectory } from './support.ts';

/** A remote repository with one commit on `master`, and a clone that has it checked out. */
async function setUp(): Promise<{ remote: TestRepository; client: GitClient; publisher: GitPublisher }> {
  const remote = new TestRepository();
  remote.git('config', 'receive.denyCurrentBranch', 'updateInstead');
  remote.commit({ README: 'Hello.' }, 'initial');
  const client = new GitClient({ repoUrl: remote.url, root: join(temporaryDirectory(), 'clone') });
  await client.init();
  await client.fetch();
  const publisher = new GitPublisher(client);
  await publisher.setAuthor('test', 'test@example.com');
  await client.checkout('master', { clean: true });
  return { remote, client, publisher };
}

test('setAuthor', async () => {
  const { client, publisher } = await setUp();
  await publisher.setAuthor('', '');
  assert.equal(await client.run(['config', '--local', 'user.name']), 'test');
  assert.equal(await client.run(['config', '--local', 'user.email']), 'test@example.com');
});

test('commits and pushes', async () => {
  const { remote, client, publisher } = await setUp();
  const before = await client.currentCommit();
  await publisher.commit('nothing');
  assert.equal(await client.currentCommit(), before);
  writeFileSync(join(client.root, 'new.yaml'), 'a: 1\n');
  await publisher.commit('add a file');
  await publisher.push('master');
  assert.equal(remote.git('rev-parse', 'master'), await client.currentCommit());
  assert.equal(remote.git('log', '-1', '--format=%an <%ae> %s'), 'test <test@example.com> add a file');
  await assert.rejects(
    publisher.push('unknown'),
    /^ArgoError: failed to push: `git push origin unknown` failed/,
  );
  await assert.rejects(publisher.push('--force'), { code: 'INVALID_ARGUMENT' });
});

test('checkoutOrOrphan', async () => {
  const { remote, client, publisher } = await setUp();
  const head = await client.currentCommit();
  await publisher.checkoutOrOrphan('master', false);
  assert.equal(await client.currentCommit(), head);
  await publisher.checkoutOrOrphan('env/dev', false);
  assert.ok(!existsSync(join(client.root, 'README')));
  assert.equal(remote.git('log', '--format=%s', 'env/dev'), 'Initial commit for env/dev');
  assert.equal(remote.git('rev-parse', 'env/dev'), await client.currentCommit());
});

test('checkoutOrNew', async () => {
  const { client, publisher } = await setUp();
  const head = await client.currentCommit();
  await publisher.checkoutOrNew('env/dev-next', 'master', false);
  assert.equal(await client.currentCommit(), head);
  assert.equal(await client.run(['branch', '--show-current']), 'env/dev-next');
  await publisher.checkoutOrNew('master', 'unknown', false);
  await assert.rejects(publisher.checkoutOrNew('other', 'unknown', false), /failed to checkout sync branch/);
});

test('removeContents', async () => {
  const { client, publisher } = await setUp();
  writeFileSync(join(client.root, 'other'), '');
  await publisher.commit('add a file');
  await publisher.removeContents([]);
  await publisher.removeContents(['README', 'does-not-exist']);
  assert.ok(!existsSync(join(client.root, 'README')));
  assert.ok(existsSync(join(client.root, 'other')));
});

test('hasFileChanged', async () => {
  const { client, publisher } = await setUp();
  const file = join(client.root, 'sample.txt');
  writeFileSync(file, 'first version');
  assert.equal(await publisher.hasFileChanged(file), true);
  await publisher.commit('add sample.txt');
  assert.equal(await publisher.hasFileChanged(file), false);
  writeFileSync(file, 'modified content');
  assert.equal(await publisher.hasFileChanged(file), true);
});

describe('notes', () => {
  test('are read and pushed', async () => {
    const { remote, client, publisher } = await setUp();
    const commit = await client.currentCommit();
    await assert.rejects(publisher.note(commit), {
      code: 'NOT_FOUND',
      message: 'failed to get commit note: no note found',
    });
    await publisher.addNote(commit, '', 'this is a test note');
    assert.equal(await publisher.note(commit), 'this is a test note');
    await publisher.addNote(commit, 'source-hydrator', 'custom namespace note');
    assert.equal(remote.git('notes', '--ref=source-hydrator', 'show', commit), 'custom namespace note');
  });

  test('of other writers are kept', async () => {
    const { remote, client, publisher } = await setUp();
    const commit = await client.currentCommit();
    await publisher.addNote(commit, '', 'first');
    const other = remote.commit({}, 'other');
    remote.git('notes', '--ref=commit', 'add', '-m', 'second', other);
    await publisher.addNote(commit, '', 'changed');
    assert.equal(remote.git('notes', '--ref=commit', 'show', other), 'second');
    assert.equal(remote.git('notes', '--ref=commit', 'show', commit), 'changed');
  });

  test('explains failures', async () => {
    const { client, publisher } = await setUp();
    const commit = await client.currentCommit();
    await client.run(['remote', 'set-url', 'origin', 'file:///nonexistent/repo.git']);
    await assert.rejects(
      publisher.addNote(commit, 'permanent', 'note'),
      /^ArgoError: failed to push note: `git push/,
    );
    const busy = temporaryDirectory();
    command(busy, 'git', ['init', '--quiet', '--bare']);
    const hook = join(busy, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "error: cannot lock ref \'refs/notes/busy\'" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await client.run(['remote', 'set-url', 'origin', `file://${busy}`]);
    await assert.rejects(
      publisher.addNote(commit, 'busy', 'note'),
      /failed to push note after \d+ attempts: /,
    );
  });

  test('isNoteConflict', () => {
    const conflicts = [
      'Updates were rejected because the remote contains work that you do not have locally. fetch first',
      'failed to push some refs: reference already exists',
      "update_ref failed for ref 'refs/notes/a': cannot update the ref: incorrect old value",
      'error: failed to update ref',
      " ! [remote rejected] refs/notes/a -> refs/notes/a (cannot lock ref 'refs/notes/a': is at 1 but expected 2)",
    ];
    for (const text of conflicts) assert.equal(isNoteConflict(text), true, text);
    assert.equal(isNoteConflict("fatal: Authentication failed for 'https://example.com/a.git'"), false);
  });
});

test('replacing tracked attributes stages the checked-out line endings even with a clean index', async () => {
  const { client, publisher } = await setUp();
  const attributes = join(client.root, '.gitattributes');
  const document = join(client.root, 'other.yaml');
  writeFileSync(attributes, '*.yaml text eol=crlf\n');
  writeFileSync(document, 'kind: Old\r\n');
  // Use an old timestamp so Git can reliably reuse the cached file.
  utimesSync(document, 1700000000, 1700000000);
  await publisher.commit('original');
  assert.equal(await client.run(['show', 'HEAD:other.yaml']), 'kind: Old');
  writeFileSync(attributes, '**/README.md linguist-generated=true\n');
  writeFileSync(join(client.root, 'new.yaml'), 'kind: New\n');
  await publisher.commit('generated attributes');
  assert.equal(await client.run(['show', 'HEAD:other.yaml']), 'kind: Old\r');
  assert.equal(await client.run(['show', 'HEAD:new.yaml']), 'kind: New');
});
