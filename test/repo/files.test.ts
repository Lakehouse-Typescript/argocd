/** Paths that users write must stay inside the repository. Expected values are answers of the original. */
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { test } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import { silentLogger } from '../../src/log.ts';
import {
  appDirectory,
  findEscapingLink,
  resolveDirectory,
  resolveInside,
  resolveValueFile,
  TempPaths,
  walk,
} from '../../src/repo/files.ts';
import { Workspace } from './support.ts';

const workspace = new Workspace();
workspace.write({
  'repo/values.yaml': 'a: b',
  'repo/app/values.yaml': 'a: b',
  'repo/app/dir/file': 'x',
  'repo-other/values.yaml': 'a: b',
  'good/target/file': 'x',
  'relative/dir/file': 'x',
  'parent/file': 'x',
  'round/file': 'x',
  'absolute/file': 'x',
  'git/.git/file': 'x',
});
const link = (target: string, path: string): void => symlinkSync(target, workspace.path(path));
link('../values.yaml', 'repo/app/up.yaml');
link('../../repo-other/values.yaml', 'repo/app/out.yaml');
link('/etc/passwd', 'repo/app/passwd');
link('loop-b', 'repo/loop-a');
link('loop-a', 'repo/loop-b');
link('dir', 'repo/app/linked-dir');
link('..', 'repo/app/to-root');
for (let i = 0; i < 11; i++) link(i === 0 ? 'values.yaml' : `chain-${i - 1}`, `repo/chain-${i}`);
link('target/file', 'good/link');
link('missing', 'good/dangling');
link('../parent', 'relative/bad');
link('dir/../../parent', 'parent/bad');
// It ends inside, but leaves the directory on the way.
link('../round/file', 'round/bad');
link('/etc', 'absolute/bad');
link('../..', 'git/.git/bad');

/** The answer in the form of the oracle. */
async function answer(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return { result: await run() };
  } catch (error) {
    return { error: workspace.anonymous(errorMessage(error)) };
  }
}

const shown = (path: string): string => workspace.anonymous(path);

test('application directories', async () => {
  const paths = [
    '.',
    './',
    '',
    'app',
    'app/',
    './app/../app',
    '..',
    '../',
    '/etc',
    '/',
    'missing',
    'values.yaml',
  ];
  paths.push('app/dir/file', 'app/dir/file/x', '../repo/app', 'app/linked-dir', 'app/../../..');
  const answers = workspace.answers(
    'app-directories',
    'path.path',
    paths.map((path) => ['@fixtures@/repo', path]),
  );
  for (const [index, path] of paths.entries()) {
    const { result, error } = answers[index] ?? {};
    const expected = error === undefined ? { result } : { error };
    if (path === 'app/dir/file/x') {
      // The original shows the error of the system, with the path of the repository.
      assert.deepEqual(await answer(() => appDirectory(workspace.path('repo'), path)), {
        error: 'app/dir/file/x: app path does not exist',
      });
      continue;
    }
    const actual = await answer(async () => shown(await appDirectory(workspace.path('repo'), path)));
    assert.deepEqual(actual, expected, path);
  }
  // A sibling whose name starts like the repository's gets past the check of the original.
  await assert.rejects(appDirectory(workspace.path('repo'), '../repo-other'), {
    message: '../repo-other: app path outside root',
  });
});

test('symbolic links that leave a directory', async () => {
  const cases = [
    { Root: 'good', Skip: [] },
    { Root: 'relative', Skip: [] },
    { Root: 'relative', Skip: ['bad'] },
    { Root: 'parent', Skip: [] },
    { Root: 'round', Skip: [] },
    { Root: 'absolute', Skip: [] },
    { Root: 'git', Skip: [] },
    { Root: 'git', Skip: ['.git'] },
  ];
  const answers = workspace.answers(
    'escaping-links',
    'path.symlinks',
    cases.map((item) => ({ ...item, Root: `@fixtures@/${item.Root}` })),
  );
  const found: (string | undefined)[] = [];
  for (const [index, { Root, Skip }] of cases.entries()) {
    const actual = await findEscapingLink(workspace.path(Root), Skip);
    assert.equal(actual === undefined, answers[index]?.error === undefined, Root);
    found.push(actual);
  }
  assert.deepEqual(found, [undefined, 'bad', undefined, 'bad', 'bad', 'bad', '.git/bad', undefined]);
});

test('value files', async () => {
  const files = ['values.yaml', '../values.yaml', '/values.yaml', '/app/values.yaml', '../../values.yaml'];
  files.push('up.yaml', 'out.yaml', 'passwd', '../loop-a', '../chain-9', '../chain-10', '..', '/', '.', '');
  files.push('linked-dir/file', 'missing.yaml', '../../repo-other/values.yaml', '/../repo-other/values.yaml');
  files.push(
    'https://example.com/values.yaml',
    'HTTP://example.com/a',
    'file:///etc/passwd',
    'ftp://example.com',
  );
  files.push('s3://bucket/values.yaml', '%zz', 'a:b', '//example.com/values.yaml', 'to-root', 'dir/');
  const cases = files.flatMap((File) => [['http', 'https'], []].map((Schemes) => ({ File, Schemes })));
  const answers = workspace.answers(
    'value-files',
    'path.valueFile',
    cases.map((item) => ({ ...item, App: '@fixtures@/repo/app', Root: '@fixtures@/repo' })),
  );
  for (const [index, { File, Schemes }] of cases.entries()) {
    const { result, error } = answers[index] ?? {};
    const actual = await answer(async () => {
      const [app, root] = [workspace.path('repo/app'), workspace.path('repo')];
      const { path, isRemote } = await resolveValueFile(app, root, File, Schemes, silentLogger);
      return { path: shown(path), remote: isRemote };
    });
    assert.deepEqual(actual, error === undefined ? { result } : { error }, `${File} ${Schemes}`);
  }
});

test('library directories', async () => {
  const directories = [
    '.',
    '/',
    'app',
    '/app',
    '../repo-other',
    'app/to-root',
    'app/passwd',
    'missing',
    '../..',
  ];
  const answers = workspace.answers(
    'directories',
    'path.directory',
    directories.map((Dir) => ({ Dir, App: '@fixtures@/repo', Root: '@fixtures@/repo' })),
  );
  for (const [index, directory] of directories.entries()) {
    const { result, error } = answers[index] ?? {};
    const actual = await answer(async () =>
      shown(await resolveDirectory(workspace.path('repo'), directory, silentLogger)),
    );
    assert.deepEqual(actual, error === undefined ? { result } : { error }, directory);
  }
});

test('all links of a path are followed', async () => {
  const root = workspace.path('repo');
  assert.equal(
    await resolveInside(workspace.path('repo/app/up.yaml'), root),
    workspace.path('repo/values.yaml'),
  );
  assert.equal(await resolveInside(workspace.path('repo/app/out.yaml'), root), undefined);
  assert.equal(await resolveInside(workspace.path('repo/app/to-root'), root), undefined);
  await assert.rejects(resolveInside(workspace.path('repo/missing'), root), { code: 'ENOENT' });
});

test('directories are walked in the order of Go', async () => {
  workspace.write({ 'order/b/x': '', 'order/b.a': '', 'order/B': '', 'order/a/z/1': '', 'order/a/z.y': '' });
  const seen: string[] = [];
  const isSkipped = (path: string): boolean => path === 'b';
  for await (const { relativePath } of walk(workspace.path('order'), isSkipped)) seen.push(relativePath);
  assert.deepEqual(seen, ['B', 'a', 'a/z', 'a/z/1', 'a/z.y', 'b.a']);
});

test('temporary paths', () => {
  const paths = new TempPaths('/tmp/repos');
  const first = paths.get('a');
  assert.match(first, /^\/tmp\/repos\/[0-9a-f-]{36}$/);
  assert.equal(paths.get('a'), first);
  assert.equal(paths.find('b'), undefined);
  assert.notEqual(paths.get('b'), first);
  paths.add('c', '/data/c');
  assert.equal(
    paths.redact(`helm template ${first}/app --values /data/c/values.yaml`),
    'helm template ./app --values ./values.yaml',
  );
  paths.remove('a');
  assert.equal(paths.find('a'), undefined);
});
