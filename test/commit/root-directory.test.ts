import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { mapConcurrent } from '../../src/async.ts';
import { RootDirectory } from '../../src/commit/root-directory.ts';
import { errorMessage } from '../../src/errors.ts';
import { Random, SEED } from '../support/conformance.ts';
import { askOriginal } from './support.ts';

/** A link, a file, or a directory when it has neither. */
interface Entry {
  path: string;
  link?: string;
  file?: string;
}

interface RootCase {
  entries: Entry[];
  paths: string[];
}

const NAMES = ['a', 'b', 'c', 'manifest.yaml'];

function randomPath(random: Random, special: readonly string[]): string {
  const length = 1 + random.int(4);
  const parts = Array.from({ length }, () =>
    random.chance(0.25) ? random.pick(special) : random.pick(NAMES),
  );
  return parts.join(random.chance(0.05) ? '//' : '/') + (random.chance(0.1) ? '/' : '');
}

const randomEntry = (random: Random): Entry => {
  const path = randomPath(random, ['a']).replace(/\/+$/, '');
  if (random.chance(0.6)) return { path, link: randomPath(random, ['..', '.', '..', '../..', '']) };
  return random.chance(0.4) ? { path, file: 'old' } : { path };
};

const randomCase = (random: Random): RootCase => ({
  entries: Array.from({ length: random.int(7) }, () => randomEntry(random)),
  paths: Array.from({ length: 1 + random.int(3) }, () => randomPath(random, ['..', '.', ''])),
});

const CASES: RootCase[] = [
  {
    entries: [],
    paths: ['a', 'a/b/c', './a', 'a/', 'a/.', '.', '..', '../a', 'a/../..', '/a', '', 'a/../b', '...'],
  },
  { entries: [{ path: 'a', link: '/etc' }], paths: ['a', 'a/b'] },
  { entries: [{ path: 'a', link: '../outside' }], paths: ['a', 'a/b'] },
  { entries: [{ path: 'a', link: 'a' }], paths: ['a', 'a/b'] },
  {
    entries: [
      { path: 'a/manifest.yaml', link: '../../x' },
      { path: 'b/manifest.yaml', link: '../x' },
    ],
    paths: ['a', 'b'],
  },
  { entries: [{ path: 'manifest.yaml', link: 'a/' }, { path: 'a' }], paths: ['.'] },
  { entries: [{ path: 'manifest.yaml' }, { path: 'a', file: 'x' }], paths: ['.', 'a', 'a/b'] },
  { entries: [], paths: ['x'.repeat(255), 'x'.repeat(256), `a/${'y'.repeat(256)}/b`] },
  // Links are followed eight times at most.
  {
    entries: Array.from({ length: 10 }, (_, index) => ({
      path: `l${index}`,
      link: index === 0 ? 'a' : `l${index - 1}`,
    })),
    paths: ['a', 'l6', 'l7', 'l8', 'l9/b', 'l6/b'],
  },
];

async function useDirectory<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'argocd-root-'));
  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function create(directory: string, entries: readonly Entry[]): Promise<void> {
  for (const { path, link, file } of entries) {
    const target = join(directory, path);
    // Entries that do not fit together are left out by the oracle, too.
    await mkdir(dirname(target), { recursive: true }).catch(() => {});
    if (link) await symlink(link, target).catch(() => {});
    else if (file) await writeFile(target, file).catch(() => {});
    else await mkdir(target, { recursive: true }).catch(() => {});
  }
}

const outcome = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
    return 'ok';
  } catch (error) {
    return errorMessage(error);
  }
};

async function write(root: RootDirectory, path: string): Promise<void> {
  const file = await root.openFile(join(path, 'manifest.yaml'), 0o777);
  await file.writeFile('new');
  await file.close();
}

async function listTree(directory: string): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(directory, path);
    if (entry.isDirectory()) lines.push(`${name}/`);
    else if (entry.isSymbolicLink()) lines.push(`${name} -> ${await readlink(path)}`);
    else lines.push(`${name} = ${await readFile(path, 'utf8')}`);
  }
  return lines.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

const run = ({ entries, paths }: RootCase): Promise<{ results: string[]; tree: string[] }> =>
  useDirectory(async (directory) => {
    await create(directory, entries);
    const root = new RootDirectory(directory);
    const results: string[] = [];
    for (const path of paths) {
      results.push(await outcome(() => root.createDirectory(path)), await outcome(() => write(root, path)));
    }
    return { results, tree: await listTree(directory) };
  });

test('writes to the same places as os.Root', async () => {
  const random = new Random(SEED);
  const cases = [...CASES, ...Array.from({ length: 1000 }, () => randomCase(random))];
  const answers = askOriginal('commit/root', 'root', cases);
  await mapConcurrent(cases, 8, async (input, index) => {
    assert.deepEqual({ result: await run(input) }, answers[index], JSON.stringify(input));
  });
});

test('never writes to a .git directory', async () => {
  const entries: Entry[] = [
    { path: '.git/hooks' },
    { path: '.git/HEAD', file: 'ref: refs/heads/main' },
    { path: 'hydrator.metadata', link: '.git/HEAD' },
    { path: 'hooks', link: '.git/hooks' },
    { path: 'deep/link', link: '../hooks' },
  ];
  await useDirectory(async (directory) => {
    await create(directory, entries);
    const before = await listTree(directory);
    const root = new RootDirectory(directory);
    for (const path of ['hydrator.metadata', '.git/x', '.GIT/x', 'hooks/x', 'deep/link/x', 'deep/.git/x']) {
      await assert.rejects(root.openFile(path), {
        code: 'INVALID_ARGUMENT',
        message: `openat ${path}: path is inside of a .git directory`,
      });
    }
    for (const path of ['.git', '.git/x', 'hooks', 'hooks/x', 'deep/link']) {
      await assert.rejects(root.createDirectory(path), /path is inside of a \.git directory/);
    }
    assert.deepEqual(await listTree(directory), before);
  });
});
