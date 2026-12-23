/** Ported from `util/git/client_test.go` and `util/git/git_test.go`. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { AskPassServer } from '../../src/git/askpass.ts';
import { GitClient, type GitClientOptions } from '../../src/git/client.ts';
import { credentialContext, gitCredentials } from '../../src/git/creds.ts';
import type { GitReference, ReferenceCache } from '../../src/git/refs.ts';
import { gitHandler, serve, TestRepository, temporaryDirectory } from './support.ts';

const clientFor = (repoUrl: string, options: Partial<GitClientOptions> = {}): GitClient =>
  new GitClient({ repoUrl, root: join(temporaryDirectory(), 'clone'), ...options });

/** A client with a clone that has everything. */
async function fetched(repo: TestRepository, options: Partial<GitClientOptions> = {}): Promise<GitClient> {
  const client = clientFor(repo.url, options);
  await client.init();
  await client.fetch();
  return client;
}

describe('resolveRevision', () => {
  const repo = new TestRepository();
  const commits = new Map<string, string>();
  const tagged = (tags: string[]): void => {
    for (const tag of tags) {
      commits.set(tag, repo.commit({}, tag));
      repo.git('tag', tag);
    }
  };
  tagged(['release-0.8', 'v0.8.0', 'v0.8.1', 'v0.8.2', 'v2.9.0', 'v2.10.3', 'v2.10.4', 'v2.11.0-rc1']);
  const head = repo.commit({}, 'head');
  commits.set('head', head);

  const cases: [revision: string, expected: string][] = [
    ['', 'head'],
    ['HEAD', 'head'],
    ['master', 'head'],
    ['refs/heads/master', 'head'],
    ['release-0.8', 'release-0.8'],
    ['v0.8.0', 'v0.8.0'],
    ['refs/tags/v0.8.0', 'v0.8.0'],
    ['v0.8.*', 'v0.8.2'],
    ['0.8.*', 'v0.8.2'],
    ['>=v2.9.0 <2.10.4', 'v2.10.3'],
    ['*', 'v2.10.4'],
    ['*-0', 'v2.11.0-rc1'],
  ];
  for (const [revision, expected] of cases) {
    test(`resolves "${revision}"`, async () => {
      assert.equal(await clientFor(repo.url).resolveRevision(revision), commits.get(expected));
    });
  }

  test('returns commit ids as they are', async () => {
    const client = clientFor('file:///nonexistent');
    const id = '0123456789abcdef0123456789abcdef01234567';
    assert.equal(await client.resolveRevision(id), id);
    assert.equal(await clientFor(repo.url).resolveRevision(head.slice(0, 7)), head.slice(0, 7));
  });

  test('fails for unknown revisions', async () => {
    const client = clientFor(repo.url);
    for (const revision of ['unresolvable', head.slice(0, 6), '99.*']) {
      await assert.rejects(client.resolveRevision(revision), {
        code: 'NOT_FOUND',
        message: `unable to resolve '${revision}' to a commit SHA: revision not found`,
      });
    }
  });

  test('rejects options', async () => {
    const client = clientFor(repo.url);
    await assert.rejects(client.resolveRevision('--upload-pack=touch /tmp/x'), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(client.fetch('--upload-pack=x'), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(client.checkout('--orphan'), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => clientFor('--upload-pack=x'), { code: 'INVALID_ARGUMENT' });
  });

  test('uses tags with a prefix', async () => {
    const prefixed = new TestRepository();
    const ids = new Map<string, string>();
    for (const tag of [
      'prod/v1.0.0-rc1',
      'prod/v1.0.0-rc2',
      'prod/v1.0.0',
      'prod/v1.0',
      'prod/v1.0.1',
      'prod/v1.1.0',
      'staging/v1.0.0',
      'staging/v2.0.0',
      'foo/bar/v1.0.0',
      'foo/bar/v1.0.1',
      'foo/baz/v1.0.0',
      'v2.0.0',
    ]) {
      ids.set(tag, prefixed.commit({}, tag));
      prefixed.git('tag', tag);
    }
    const expectations: [revision: string, tagPrefix: string, tag: string | undefined][] = [
      ['v1.0.0', 'prod/', 'prod/v1.0.0'],
      ['v1.0.0-rc1', 'prod/', 'prod/v1.0.0-rc1'],
      ['< v1.0.0-rc3', 'prod/', 'prod/v1.0.0-rc2'],
      ['v1.0.*', 'prod/', 'prod/v1.0.1'],
      ['v1.*', 'prod/', 'prod/v1.1.0'],
      ['> v1.0.0 < v1.1.0', 'prod/', 'prod/v1.0.1'],
      ['v*', 'staging/', 'staging/v2.0.0'],
      ['v1.0.*', 'foo/bar/', 'foo/bar/v1.0.1'],
      ['v1.0.0', 'foo/baz/', 'foo/baz/v1.0.0'],
      ['v1.0', 'prod/', 'prod/v1.0'],
      ['v1.1', 'prod/', undefined],
      ['v1.0.*', 'dev/', undefined],
      ['v2.*', '', 'v2.0.0'],
    ];
    for (const [revision, tagPrefix, tag] of expectations) {
      const found = clientFor(prefixed.url, { tagPrefix }).resolveRevision(revision);
      if (tag === undefined) await assert.rejects(found, /revision not found/);
      else assert.equal(await found, ids.get(tag), revision);
    }
  });

  test('lists branches and tags', async () => {
    const { branches, tags } = await clientFor(repo.url).listRefs();
    assert.deepEqual(branches, ['master']);
    assert.deepEqual(tags, [...commits.keys()].filter((tag) => tag !== 'head').sort());
  });

  test('resolves annotated tags to their commit', async () => {
    const annotated = new TestRepository();
    const commit = annotated.commit();
    annotated.git('tag', '-a', 'v1.0.0', '-m', 'release');
    assert.equal(await clientFor(annotated.url).resolveRevision('v1.0.0'), commit);
  });

  test('asks once when a cache is used', async () => {
    let fetches = 0;
    let stored: GitReference[] | undefined;
    let lock: string | undefined;
    const referenceCache: ReferenceCache = {
      lockTimeoutMs: 5000,
      get: async () => (stored ? { references: stored } : lock === undefined ? {} : { lockId: lock }),
      lock: async (_, id) => {
        lock ??= id;
      },
      set: async (_, references) => {
        stored = references;
      },
      unlock: async () => {
        lock = undefined;
      },
    };
    const options: Partial<GitClientOptions> = {
      referenceCache,
      useCachedReferences: true,
      observe: () => {
        fetches++;
        return () => {};
      },
    };
    const found = await Promise.all(
      Array.from({ length: 5 }, () => clientFor(repo.url, options).resolveRevision('master')),
    );
    assert.deepEqual(new Set(found), new Set([head]));
    assert.equal(fetches, 1);
  });
});

describe('fetch and checkout', () => {
  test('init keeps an existing clone', async () => {
    const repo = new TestRepository();
    const client = await fetched(Object.assign(repo, { first: repo.commit({ a: '1' }) }));
    await client.checkout('master');
    writeFileSync(join(client.root, 'untracked'), '');
    await client.init();
    assert.ok(existsSync(join(client.root, 'untracked')));
    await client.checkout('master', { clean: true });
    assert.ok(!existsSync(join(client.root, 'untracked')));
  });

  test('fetches one commit when a depth is given', async () => {
    const repo = new TestRepository();
    repo.commit({ a: '1' });
    const commit = repo.commit({ a: '2' });
    const client = clientFor(repo.url);
    await client.init();
    assert.equal(await client.hasRevision(commit), false);
    await client.fetch(commit, 1);
    assert.equal(await client.hasRevision(commit), true);
    await client.checkout(commit);
    assert.equal(await client.run(['rev-list', '--count', 'HEAD']), '1');
    assert.equal(await client.currentCommit(), commit);
  });

  test('removes branches that are gone', async () => {
    const repo = new TestRepository();
    repo.commit();
    repo.git('branch', 'test/foo');
    const client = await fetched(repo);
    repo.git('branch', '-D', 'test/foo');
    repo.git('branch', 'test/foo/bar');
    await client.fetch();
  });

  test('explains unknown revisions', async () => {
    const repo = new TestRepository();
    repo.commit();
    const client = await fetched(repo);
    await assert.rejects(client.checkout('unknown'), {
      code: 'GIT_FAILED',
      message:
        "failed to checkout unknown: `git checkout --force unknown` failed exit status 1: error: pathspec 'unknown' did not match any file(s) known to git",
    });
  });

  test('knows annotated tags', async () => {
    const repo = new TestRepository();
    const commit = repo.commit();
    repo.git('tag', '-a', 'annotated', '-m', 'release');
    repo.git('tag', 'light');
    const client = await fetched(repo);
    for (const revision of ['HEAD', 'blorp', commit, 'light']) {
      assert.equal(await client.isAnnotatedTag(revision), false);
    }
    assert.equal(await client.isAnnotatedTag('annotated'), true);
  });

  test('updates submodules only when asked to', async (context) => {
    process.env['GIT_ALLOW_PROTOCOL'] = 'file';
    context.after(() => {
      delete process.env['GIT_ALLOW_PROTOCOL'];
    });
    const inner = new TestRepository();
    inner.commit({ 'inner.yaml': 'a: 1\n' });
    const outer = new TestRepository();
    outer.git('submodule', '--quiet', 'add', inner.directory, 'inner');
    outer.commit();
    const client = await fetched(outer);
    await client.checkout('master');
    assert.ok(!existsSync(join(client.root, 'inner', 'inner.yaml')));
    await client.checkout('master', { submodules: true });
    assert.equal(readFileSync(join(client.root, 'inner', 'inner.yaml'), 'utf8'), 'a: 1\n');
    await client.run(['config', '--file=.gitmodules', 'submodule.inner.url', `${inner.directory}-moved`]);
    await client.updateSubmodules();
    assert.equal(await client.run(['config', 'submodule.inner.url']), `${inner.directory}-moved`);
  });

  test('removes the temporary files of killed fetches', async () => {
    const client = clientFor('file:///nonexistent/repository');
    await client.init();
    const packs = join(client.root, '.git', 'objects', 'pack');
    const hourAgo = Date.now() / 1000 - 3600;
    const old = ['tmp_pack_a', 'tmp_idx_a', 'tmp_rev_a', 'tmp_mtimes_a', 'pack-0123.pack'];
    for (const name of [...old, 'tmp_pack_new']) writeFileSync(join(packs, name), '');
    mkdirSync(join(packs, 'tmp_pack_directory'));
    for (const name of [...old, 'tmp_pack_directory']) utimesSync(join(packs, name), hourAgo, hourAgo);
    await assert.rejects(client.fetch(), { code: 'GIT_FAILED' });
    for (const name of old.slice(0, 4)) assert.ok(!existsSync(join(packs, name)), name);
    for (const name of ['pack-0123.pack', 'tmp_pack_new', 'tmp_pack_directory']) {
      assert.ok(existsSync(join(packs, name)), name);
    }
  });

  test('fetches files from Git LFS', async () => {
    const repo = new TestRepository();
    repo.git('lfs', 'install', '--local');
    repo.git('lfs', 'track', '*.yaml');
    repo.commit({ 'large.yaml': 'content: large\n' });
    const plain = await fetched(repo);
    await plain.checkout('master');
    assert.match(readFileSync(join(plain.root, 'large.yaml'), 'utf8'), /^version https:\/\/git-lfs/);
    assert.deepEqual(await plain.listLargeFiles(), ['large.yaml']);
    const client = await fetched(repo, { enableLfs: true });
    await client.checkout('master');
    assert.equal(readFileSync(join(client.root, 'large.yaml'), 'utf8'), 'content: large\n');
  });

  test('does not run commands from a repository that poses as a bare one', async () => {
    const marker = join(temporaryDirectory(), 'marker');
    const attacker = new TestRepository();
    attacker.write({
      HEAD: 'ref: refs/heads/master\n',
      'objects/keep': '',
      'refs/keep': '',
      config: `[remote "origin"]\n\turl = .\n\tuploadpack = "touch ${marker}; git-upload-pack"\n`,
    });
    attacker.commit();
    // Settings of the machine would hide what the client sets itself.
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
    for (const builtInConfig of [true, false]) {
      const client = await fetched(attacker, { builtInConfig, env });
      await client.checkout('master', { clean: true });
      // This is what writing through a link to `.git/HEAD` can do.
      writeFileSync(join(client.root, '.git', 'HEAD'), 'patches: []\n');
      if (builtInConfig) await assert.rejects(client.fetch(), /cannot use bare repository/);
      else await client.fetch().catch(() => {});
      assert.equal(existsSync(marker), !builtInConfig);
    }
  });
});

describe('information about commits', () => {
  test('revisionMetadata', async () => {
    const repo = new TestRepository();
    repo.git('config', 'user.name', 'FooBar ||| something\nelse');
    const trailers = [
      'Argocd-reference-commit-author: test-author <test@example.com>',
      'Argocd-reference-commit-date: 2024-05-06T07:08:09+02:00',
      'Argocd-reference-commit-subject: chore: make a change',
      'Argocd-reference-commit-sha: abc123',
      'Argocd-reference-commit-repourl: https://git.example.com/test/repo.git',
    ];
    const message = `| Initial commit |\n\n(╯°□°)╯︵ ┻━┻\n\n${trailers.join('\n')}`;
    const commit = repo.commit({}, message);
    const bare = repo.commit({}, 'no trailers');
    repo.git('tag', 'b', commit);
    repo.git('tag', 'a', commit);
    const client = await fetched(repo);
    assert.deepEqual(await client.revisionMetadata(commit), {
      author: 'Jane Doe <jane@example.com>',
      date: '2024-01-02T03:04:05Z',
      tags: ['a', 'b'],
      message,
      references: [
        {
          commit: {
            author: '"test-author" <test@example.com>',
            date: '2024-05-06T07:08:09+02:00',
            subject: 'chore: make a change',
            sha: 'abc123',
            repoUrl: 'https://git.example.com/test/repo.git',
          },
        },
      ],
    });
    assert.deepEqual(await client.revisionMetadata(bare), {
      author: 'Jane Doe <jane@example.com>',
      date: '2024-01-02T03:04:05Z',
      message: 'no trailers',
    });
  });

  test('changedFiles', async () => {
    const repo = new TestRepository();
    const first = repo.commit();
    const second = repo.commit({ README: 'Hello.' });
    const client = await fetched(repo);
    assert.deepEqual(await client.changedFiles(second, second), []);
    assert.deepEqual(await client.changedFiles(first, second), ['README']);
    await assert.rejects(client.changedFiles(first, 'HEAD'), {
      message: 'invalid revision provided, must be SHA',
    });
    await assert.rejects(
      client.changedFiles('0'.repeat(40), '1'.repeat(40)),
      /^ArgoError: failed to diff 0+\.\.1+: /,
    );
  });

  test('listFiles', async () => {
    const outside = temporaryDirectory();
    writeFileSync(join(outside, 'c.yaml'), '');
    const repo = new TestRepository();
    repo.write({ 'a.yaml': '', 'subdir/b.yaml': '' });
    symlinkSync(join(outside, 'c.yaml'), join(repo.directory, 'link.yaml'));
    repo.commit();
    const client = await fetched(repo);
    await client.checkout('master');
    assert.deepEqual(await client.listFiles('*.yaml'), ['a.yaml', 'link.yaml', 'subdir/b.yaml']);
    assert.deepEqual(await client.listFiles('*.yaml', { useDoublestar: true }), ['a.yaml']);
    assert.deepEqual(await client.listFiles(join(outside, '*.yaml'), { useDoublestar: true }), []);
  });

  test('listFiles with the patterns of the Git generator', async () => {
    const repo = new TestRepository();
    const files = [
      'cluster-charts/cluster1/mychart/charts/mysubchart/values.yaml',
      'cluster-charts/cluster1/mychart/values.yaml',
      'cluster-charts/cluster1/myotherchart/values.yaml',
      'cluster-charts/cluster2/values.yaml',
      'cluster-config/engineering/dev/config.json',
      'cluster-config/engineering/production/config.json',
      'p1/app2/config.json',
      'p1/app3/config.json',
      'p1/config.json',
      'p1/p2/config.json',
      'some-path/staging/values.yaml',
      'some-path/values.yaml',
    ];
    repo.write(Object.fromEntries(files.map((file) => [file, ''])));
    repo.commit();
    const client = await fetched(repo);
    await client.checkout('master');
    const [subchart = '', mychart = '', otherChart = '', cluster2 = '', dev = '', production = ''] = files;
    const p1 = files.slice(6, 10);
    const cases: [pattern: string, doublestar: string[], old: string[]][] = [
      ['**/config.json', files.slice(4, 10), files.slice(4, 10)],
      ['some-path/*.yaml', ['some-path/values.yaml'], files.slice(10)],
      ['p1/**/config.json', p1, p1.filter((file) => file !== 'p1/config.json')],
      ['cluster-config/**/config.json', [dev, production], [dev, production]],
      ['cluster-config/*/dev/config.json', [dev], [dev]],
      ['cluster-charts/*/*/values.yaml', [mychart, otherChart], [subchart, mychart, otherChart]],
      ['cluster-charts/*/values.yaml', [cluster2], [subchart, mychart, otherChart, cluster2]],
    ];
    for (const [pattern, doublestar, old] of cases) {
      const found = await client.listFiles(pattern, { useDoublestar: true });
      assert.deepEqual(found.sort(), doublestar, pattern);
      assert.deepEqual((await client.listFiles(pattern)).sort(), old, pattern);
    }
  });
});

describe('over HTTP', () => {
  test('uses the credentials for all operations', async () => {
    const root = temporaryDirectory();
    const repo = new TestRepository(join(root, 'repo.git'));
    const commit = repo.commit({ 'a.yaml': 'a: 1\n' });
    const expected = `Basic ${Buffer.from('user:s3cret!').toString('base64')}`;
    const requests: string[] = [];
    const url = await serve(
      gitHandler(root, ({ method, url, headers }) => {
        const isAllowed = headers.authorization === expected;
        requests.push(`${isAllowed ? 'known' : 'unknown'} ${method} ${url}`);
        return isAllowed;
      }),
    );
    const repoUrl = `${url}/repo.git`;
    const store = await AskPassServer.start();
    after(() => store.close());
    const context = credentialContext({ store });
    for (const forceHttpBasicAuth of [true, false]) {
      const credentials = gitCredentials(
        { repo: repoUrl, username: 'user', password: 's3cret!', forceHttpBasicAuth },
        context,
      );
      const client = clientFor(repoUrl, { credentials });
      await client.init();
      assert.equal(await client.resolveRevision('master'), commit);
      await client.fetch();
      await client.checkout(commit);
      assert.equal(readFileSync(join(client.root, 'a.yaml'), 'utf8'), 'a: 1\n');
      // The header is sent without being asked for only when that was demanded.
      const unknown = requests.splice(0).filter((request) => request.startsWith('unknown'));
      assert.equal(unknown.length, forceHttpBasicAuth ? 0 : 1);
    }

    const stranger = clientFor(repoUrl);
    await stranger.init();
    await assert.rejects(stranger.resolveRevision('master'), {
      code: 'UNAUTHENTICATED',
      message: 'failed to list refs: authentication required: no access',
    });
    await assert.rejects(stranger.fetch(), (error: Error) => {
      assert.match(
        error.message,
        /^failed to authenticate to git repository "http:\S+": no credentials matched this URL: /,
      );
      assert.match(error.message, /terminal prompts disabled/);
      return true;
    });

    const wrong = gitCredentials({ repo: repoUrl, username: 'user', password: 'wr0ng-secret' }, context);
    const denied = clientFor(repoUrl, { credentials: wrong });
    await denied.init();
    await assert.rejects(denied.fetch(), (error: Error) => {
      assert.doesNotMatch(error.message, /wr0ng/);
      return true;
    });
  });

  test('repeats temporary failures when asked to', async () => {
    let requests = 0;
    const root = temporaryDirectory();
    const commit = new TestRepository(join(root, 'repo.git')).commit();
    const handler = gitHandler(root);
    const url = await serve((request, response) => {
      if (++requests < 3) response.writeHead(503).end();
      else handler(request, response);
    });
    const client = clientFor(`${url}/repo.git`);
    await assert.rejects(client.resolveRevision('master'), { code: 'UNAVAILABLE' });
    requests = 0;
    const env = { ...process.env, ARGOCD_GIT_ATTEMPTS_COUNT: '3', ARGOCD_GIT_RETRY_DURATION: '1ms' };
    assert.equal(await clientFor(`${url}/repo.git`, { env }).resolveRevision('master'), commit);
    assert.equal(requests, 3);
  });
});

test('missing repositories have a short error', async () => {
  await assert.rejects(clientFor('file:///nonexistent/repo.git').resolveRevision('master'), {
    code: 'NOT_FOUND',
    message: 'failed to list refs: repository not found',
  });
});

test('stops at the time limit without leaving a lock file', async () => {
  const repo = new TestRepository();
  repo.write({ '.gitattributes': '* filter=slow\n', a: '1', b: '2' });
  repo.commit();
  const env = { ...process.env, ARGOCD_EXEC_TIMEOUT: '300ms' };
  const slow = await fetched(repo, { env });
  await slow.run(['config', 'filter.slow.smudge', 'sleep 5; cat']);
  const start = Date.now();
  await assert.rejects(slow.checkout('master'), { code: 'TIMEOUT' });
  assert.ok(Date.now() - start < 4000);
  assert.ok(!existsSync(join(slow.root, '.git', 'index.lock')));
});
