import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { globDoublestar, isValidPattern, matchDoublestar } from '../../src/git/doublestar.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-repo';
const PATTERNS = [
  '*',
  '**',
  '/*',
  '*c',
  'a*',
  'a*/b',
  'a*b*c*d*e*',
  'ab[c]',
  'ab[b-d]',
  'ab[e-g]',
  'ab[^c]',
  'ab[!b-d]',
  'a???b',
  'a\\*b',
  'a[^a]b',
  '[]a]',
  '[-]',
  '[x-]',
  '[-x]',
  '[\\-x]',
  '[a-b-c]',
  '[]',
  '[',
  '[^',
  '[^bc',
  'a[',
  'a\\',
  'a/**',
  'a/**/',
  '**/c',
  'a/**/b',
  'a/**/b/**/c',
  '**/*.yaml',
  '{a,b}',
  '{a,b}/c',
  'a/{b,c/**}/d',
  '{a,{b,c}}',
  '{a',
  'a}',
  '{}',
  '{,a}',
  '{a,b}{c,d}',
  'a**',
  'a**/b',
  '**a/b',
  '[{]',
  '[{a,b}]',
  '\\{a,b\\}',
  'ü',
  '?',
  '[a-ü]',
  'a//b',
  '',
  '**/**/a',
  '***',
  '*/**',
  '**/',
  'apps/*/values-{dev,prod}.yaml',
  '[a-z][0-9]',
  '[^/]',
  'a?b',
  '\\a',
  '*\\/b',
]; // prettier-ignore
const NAMES = [
  '',
  'a',
  'b',
  'c',
  'ab',
  'abc',
  'a/b',
  'a/b/c',
  'a/c/d',
  'a/c/x/d',
  'a/b/d',
  'a*b',
  'a/',
  'a/b/',
  'a/x/y/b',
  'ü',
  'aüüüb',
  '{a,b}',
  '{',
  'x',
  '-',
  ']',
  'values.yaml',
  'x/values.yaml',
  '/a',
  '.a',
  'apps/x/values-dev.yaml',
  'a1',
  'bd',
];

const randomText = (random: Random, parts: string[]): string =>
  Array.from({ length: random.int(7) }, () => random.pick(parts)).join('');

test('patterns match like in the original', () => {
  const random = new Random(SEED);
  const cases = PATTERNS.flatMap((pattern) => NAMES.map((name) => [pattern, name] as const));
  for (let i = 0; i < 4000; i++) {
    const pattern = randomText(random, [
      'a',
      'b',
      '/',
      '*',
      '**',
      '**/',
      '/**',
      '?',
      '{a,b/c}',
      '{',
      '}',
      ',',
      '[ab]',
      '[^a]',
      '\\',
      'c',
    ]);
    cases.push([pattern, randomText(random, ['a', 'b', 'c', '/', 'ab', '*'])]);
  }
  const answers = originalAnswers(
    'git/doublestar',
    cases.map((p) => ({ op: 'doublestar.match', p })),
    ORACLE,
  );
  for (const [index, [pattern, name]] of cases.entries()) {
    const expected = answers[index];
    const label = JSON.stringify([pattern, name]);
    // The original notices some malformed patterns only when it has to read all of them.
    if (expected?.error || !isValidPattern(pattern)) {
      assert.throws(() => matchDoublestar(pattern, name), /syntax error in pattern/, label);
    } else if (/\*\{/.test(pattern) && !expected?.result) {
      // At the end of a name, the original does not see that `**{}` means the same as `**`.
    } else {
      assert.equal(matchDoublestar(pattern, name), expected?.result, label);
    }
  }
});

test('patterns that would take too long are rejected or fast', () => {
  assert.throws(() => matchDoublestar('{a,b}'.repeat(20), 'x'), /too many alternatives/);
  assert.equal(matchDoublestar(`${'**/*a*'.repeat(30)}b`, 'a/'.repeat(500)), false);
});

const root = mkdtempSync(join(tmpdir(), 'doublestar-'));
after(() => rmSync(root, { recursive: true, force: true }));
for (const file of ['a/b/c.yaml', 'a/b/d.json', 'a/c.yaml', 'e.yaml', '.hidden/f.yaml', 'x[1]/g.yaml']) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), '');
}
symlinkSync('a', join(root, 'link'));
symlinkSync('.', join(root, 'a', 'loop'));

test('globs find files and directories', () => {
  const find = (pattern: string): string[] => globDoublestar(root, pattern);
  assert.deepEqual(find('*.yaml'), ['e.yaml']);
  assert.deepEqual(find('a/*'), ['a/b', 'a/c.yaml', 'a/loop']);
  assert.deepEqual(find('a/b/**'), ['a/b', 'a/b/c.yaml', 'a/b/d.json']);
  assert.deepEqual(find('{e,a/c}.yaml'), ['a/c.yaml', 'e.yaml']);
  assert.deepEqual(find('x\\[1\\]/*'), ['x[1]/g.yaml']);
  assert.deepEqual(find('link/c.yaml'), ['link/c.yaml']);
  assert.deepEqual(find('.hidden/**/*.yaml'), ['.hidden/f.yaml']);
  assert.deepEqual(find('../*'), []);
  assert.deepEqual(find('missing/*'), []);
  assert.deepEqual(find('**/b/*.yaml'), ['a/b/c.yaml', 'link/b/c.yaml']);
});

test('globs give files in the order of the original', () => {
  const find = (pattern: string): string[] => globDoublestar(tree, pattern);
  const tree = join(root, 'tree');
  for (const file of [
    'b/c/a.yaml',
    'b/c/z.json',
    'a.yaml',
    'b.yaml',
    'c/x/b.yaml',
    'aa/a.yaml',
    'aa/bb/d.yaml',
    'z.yaml',
  ]) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), '');
  }
  const patterns = [
    '**/*.yaml',
    '**',
    'a*/**',
    '*/*/*',
    '{z,b,a}.yaml',
    '{c,b,aa}/**/*.yaml',
    '**/{b,a}.yaml',
    '{b,aa}/{c,bb}/{z.json,a.yaml,d.yaml}',
    '{**/b.yaml,*.yaml}',
    '**/[b-c]*/**/*.yaml',
    'b/c/a.yaml',
    'b/c/a.yml',
    'b/*/',
    '{a,b}{a,}/**',
    '../tree/*.yaml',
    '**/x*/*',
    '\\a.yaml',
    'nothing/{a,b}',
  ];
  const calls = patterns.map((pattern) => ({ op: 'doublestar.glob', p: ['@fixtures@', pattern] }));
  process.env['ORACLE_FIXTURES'] = tree;
  const answers = originalAnswers('git/doublestar-glob', calls, ORACLE);
  for (const [index, pattern] of patterns.entries()) {
    // The original may list a file twice.
    const { result } = answers[index] ?? {};
    const expected = pattern.startsWith('..') || !Array.isArray(result) ? [] : [...new Set(result)];
    assert.deepEqual(find(pattern.replace(/\/$/, '')), expected, pattern);
  }
});
