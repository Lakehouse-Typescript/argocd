/** Port of the original's util/io/files/tar_test.go, with more hostile archives. */
import { equal, ok, rejects } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  type PackOptions,
  packDirectory,
  type UnpackOptions,
  unpackArchive,
  unpackFile,
} from '../../src/repo/tar.ts';
import { temporaryDirectory } from '../git/support.ts';
import { createTar, type TarEntry, Workspace } from './support.ts';

const NO_LIMIT = { isCompressed: true, maxSize: Number.POSITIVE_INFINITY };

/** Paths below a directory, with the targets of links. */
async function listing(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    found[path.slice(directory.length + 1)] = entry.isSymbolicLink() ? await readlink(path) : '';
  }
  return found;
}

/** The names in a packed directory, as the system's `tar` sees them. */
async function packed(directory: string, options: PackOptions): Promise<{ files: number; names: string[] }> {
  const archive = await packDirectory(directory, options);
  try {
    const { stdout, stderr } = spawnSync('tar', ['-tzf', archive.path], { encoding: 'utf8' });
    equal(stderr, '');
    const names = stdout.split('\n').filter((name) => name !== '');
    return { files: archive.files, names: names.map((name) => name.replace(/\/$/, '')) };
  } finally {
    await archive.close();
    ok(!existsSync(archive.path));
  }
}

const link = (name: string, target: string): TarEntry => ({ name, type: '2', target });
const directory = (name: string): TarEntry => ({ name, type: '5' });

async function unpack(entries: TarEntry[], options: Partial<UnpackOptions> = {}): Promise<string> {
  const target = join(temporaryDirectory(), 'unpacked');
  const archive = Readable.from([gzipSync(createTar(...entries))]);
  await unpackArchive(archive, target, { ...NO_LIMIT, ...options });
  return target;
}

test('packs files, directories and links', async () => {
  const app = new Workspace('files').path('files', 'app');
  const all = await packed(app, {});
  equal(all.files, 3);
  equal(all.names.length, 7);
  const cases: [PackOptions, number, number][] = [
    [{ exclude: ['README.md'] }, 2, 6],
    [{ exclude: ['README.md', 'applicationset/latest'] }, 1, 4],
  ];
  for (const [options, files, names] of cases) {
    const result = await packed(app, options);
    equal(result.files, files);
    equal(result.names.length, names);
  }
});

test('includes and excludes files by pattern', async () => {
  const app = new Workspace('files').path('files', 'helm-app');
  const chart = 'charts/podinfo';
  const cases: { options: PackOptions; has: string[]; hasNot: string[] }[] = [
    {
      options: { include: ['*.yaml', '*.yml', '*.json', '*.tpl', 'Chart.lock'] },
      has: ['templates/_helpers.tpl', `${chart}/templates/_helpers.tpl`, 'Chart.lock', `${chart}/Chart.yaml`],
      hasNot: [],
    },
    {
      options: { include: ['*.yaml', 'charts/**'] },
      has: [`${chart}/templates/_helpers.tpl`, `${chart}/values.yaml`, 'kustomization.yaml'],
      hasNot: ['templates/_helpers.tpl'],
    },
    { options: { include: ['*'] }, has: [`${chart}/templates/_helpers.tpl`], hasNot: [] },
    {
      options: { exclude: ['charts/**'] },
      has: ['kustomization.yaml'],
      hasNot: [`${chart}/templates/_helpers.tpl`, `${chart}/Chart.yaml`],
    },
    {
      options: { include: ['charts/**'], exclude: ['charts/**/templates/*.yaml'] },
      has: [`${chart}/templates/_helpers.tpl`, `${chart}/values.yaml`],
      hasNot: [`${chart}/templates/deployment.yaml`],
    },
  ];
  for (const { options, has, hasNot } of cases) {
    const { names } = await packed(app, options);
    for (const name of has) ok(names.includes(name), name);
    for (const name of hasNot) ok(!names.includes(name), name);
  }
});

test('unpacks what was packed', async () => {
  const workspace = new Workspace('files');
  const source = workspace.path('files', 'app');
  const long = `${'directory-'.repeat(15)}/${'ä'.repeat(60)}.yaml`;
  workspace.write({ [`files/app/${long}`]: 'a: b\n'.repeat(20_000) });
  symlinkSync(long, join(source, 'long-link'));
  const archive = await packDirectory(source);
  try {
    equal(statSync(archive.path).size, archive.size);
    // The target is behind a link.
    mkdirSync(workspace.path('real'));
    symlinkSync('real', workspace.path('link'));
    const target = workspace.path('link', 'new');
    await unpackFile(archive.path, target, NO_LIMIT);
    const found = await listing(target);
    equal(found['applicationset/readme-symlink'], '../README.md');
    equal(found['long-link'], long);
    equal(Object.keys(found).length, 10);
    equal(readFileSync(join(target, 'long-link'), 'utf8').length, 100_000);
    // GNU tar agrees.
    const check = spawnSync('tar', ['-dzf', archive.path, '-C', source], { encoding: 'utf8' });
    // Times are rounded to seconds, and archives do not say who owns the files.
    equal((check.stdout + check.stderr).replace(/.*: (Mod time|Uid|Gid) differs\n/g, ''), '');
  } finally {
    await archive.close();
  }
});

test('keeps permissions when asked to', async () => {
  const source = new Workspace('files').path('files', 'executable');
  const archive = await packDirectory(source);
  try {
    const mode = async (keepMode: boolean): Promise<number> => {
      const target = join(temporaryDirectory(), 'unpacked');
      await unpackFile(archive.path, target, { ...NO_LIMIT, keepMode });
      return statSync(join(target, 'script.sh')).mode & 0o777;
    };
    equal(await mode(true), statSync(join(source, 'script.sh')).mode & 0o777);
    equal(await mode(false), 0o644);
  } finally {
    await archive.close();
  }
});

test('writes links that stay inside', async () => {
  const first = await unpack([link('link.txt', 'later.txt'), { name: 'later.txt', content: 'content' }]);
  equal(readFileSync(join(first, 'link.txt'), 'utf8'), 'content');
  const cases: [string, string, string][] = [
    ['link.txt', 'missing.txt', 'missing.txt'],
    ['link', '/etc/passwd', 'etc/passwd'],
    ['a/b/link', '../c', '../c'],
    ['a/link', '..', '..'],
    ['link', './x/../y', 'y'],
  ];
  for (const [name, target, expected] of cases) {
    equal(await readlink(join(await unpack([link(name, target)]), name)), expected);
  }
});

test('never leaves the target directory', async () => {
  const escapes = /path escapes from parent/;
  const cases: [TarEntry[], RegExp][] = [
    [[{ name: '../outside', content: 'evil' }], escapes],
    [[{ name: 'foo/../../outside', content: 'evil' }], escapes],
    [[directory('../outside')], escapes],
    [[link('link', 'link2'), link('link2', '../../../outside')], escapes],
    [[directory('dir'), link('link', 'dir/../../secret')], escapes],
    [
      [link('d/up', '..'), link('d/up/escape', '../secret')],
      /illegal symlink parent directory "d\/up" for "d\/up\/escape"/,
    ],
    [
      [directory('dir'), link('dir/d/up', '..'), link('dir/d/up/link', 'target')],
      /illegal symlink parent directory "dir\/d\/up" for "dir\/d\/up\/link"/,
    ],
    [[link('a', 'b'), link('b', 'a'), { name: 'a/file' }], /too many levels of symbolic links/],
  ];
  for (const [entries, expected] of cases) await rejects(unpack(entries), expected);
  await rejects(
    unpackArchive(Readable.from([]), './relative', NO_LIMIT),
    /dstPath points to a relative path/,
  );

  const exploit = await packDirectory(new Workspace('files').path('files', 'symlink-exploit'));
  try {
    await rejects(unpackFile(exploit.path, join(temporaryDirectory(), 'x'), NO_LIMIT), escapes);
  } finally {
    await exploit.close();
  }
});

test('writes through links only inside of the target', async () => {
  const target = await unpack([
    directory('real'),
    link('alias', 'real'),
    { name: 'alias/file', content: 'x' },
  ]);
  equal(readFileSync(join(target, 'real', 'file'), 'utf8'), 'x');
  // A link that was there before the archive.
  const root = temporaryDirectory();
  mkdirSync(join(root, 'target'));
  symlinkSync(root, join(root, 'target', 'out'));
  const archive = Readable.from([gzipSync(createTar({ name: 'out/file', content: 'evil' }))]);
  await rejects(unpackArchive(archive, join(root, 'target'), NO_LIMIT), /path escapes from parent/);
  ok(!existsSync(join(root, 'file')));
});

test('refuses broken and too large archives', async () => {
  const bomb = [{ name: 'zeros', content: '0'.repeat(1_000_000) }];
  await rejects(unpack(bomb, { maxSize: 100_000 }), /unexpected EOF/);
  await rejects(unpack([{ name: 'short', content: 'abc', size: 5000 }]), /unexpected EOF/);
  await rejects(unpack([{ name: 'x', type: 'x', size: 100_000_000 }]), /invalid tar header/);
  await rejects(unpack([{ name: 'x', type: 'x', content: '99 path=a\n' }]), /invalid tar header/);
  const target = join(temporaryDirectory(), 'target');
  const garbage = Buffer.alloc(1024, 'garbage');
  await rejects(unpackArchive(Readable.from([garbage]), target, NO_LIMIT), /error reading file: .*header/);
  const plain = { ...NO_LIMIT, isCompressed: false };
  await rejects(unpackArchive(Readable.from([garbage]), target, plain), /invalid tar header/);
  const controller = new AbortController();
  controller.abort();
  const { signal } = controller;
  await rejects(unpackArchive(Readable.from([createTar()]), target, { ...plain, signal }), {
    code: 'ABORTED',
  });
});

test('reads archives of other programs', async () => {
  const source = temporaryDirectory();
  const name = `${'long-'.repeat(30)}/${'name-'.repeat(30)}`;
  mkdirSync(join(source, name), { recursive: true });
  writeFileSync(join(source, name, 'file'), 'content');
  symlinkSync(`${'x'.repeat(150)}`, join(source, 'link'));
  for (const format of ['gnu', 'pax', 'ustar']) {
    const archive = join(temporaryDirectory(), 'archive.tar');
    const names = format === 'ustar' ? [name.slice(0, 150)] : ['.'];
    const { stderr } = spawnSync('tar', [`--format=${format}`, '-cf', archive, ...names], {
      cwd: source,
      encoding: 'utf8',
    });
    if (format !== 'ustar') equal(stderr, '');
    const target = join(temporaryDirectory(), 'target');
    await unpackFile(archive, target, { isCompressed: false, maxSize: Number.POSITIVE_INFINITY });
    if (format !== 'ustar') {
      equal(readFileSync(join(target, name, 'file'), 'utf8'), 'content');
      equal(await readlink(join(target, 'link')), 'x'.repeat(150));
    }
  }
});
