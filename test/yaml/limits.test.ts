/** Hostile input must fail or finish soon, and never with anything else than an ArgoError. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseYaml, parseYamlDocuments, splitYaml, stringifyYaml } from '../../src/yaml/index.ts';
import { outcomeOf } from './support.ts';

const TOO_DEEP = 'error: yaml: exceeded max depth of 1000';
const TOO_MANY_ALIASES = 'error: yaml: document contains excessive aliasing';

// From limit_test.go of go-yaml v2, where the depth is limited to 10,000 levels.
const kib = 1024;
const maps = (size: number): string => `a: &a [{a}${',{a}'.repeat(size / 4 - 1)}]`;
const LIMITS: [name: string, text: string, error?: string][] = [
  [
    'maps with 100 aliases',
    `{a: &a [{a}${',{a}'.repeat((1000 * kib) / 4 - 100)}], b: &b [*a${',*a'.repeat(99)}]}`,
    TOO_MANY_ALIASES,
  ],
  ['deeply nested slices', '['.repeat(1000 * kib), TOO_DEEP],
  ['deeply nested maps', `x: ${'{'.repeat(1000 * kib)}`, TOO_DEEP],
  ['deeply nested indents', '- '.repeat(1000 * kib), TOO_DEEP],
  ['1000-indent lines', `${'- '.repeat(1000)}\n`.repeat(kib / 2)],
  ['1kb of maps', maps(kib)],
  ['1000kb of maps', maps(1000 * kib)],
  ['slice nested at max-depth', `${'['.repeat(1000)}1${',1'.repeat(500 * kib)}${']'.repeat(1000)}`],
  ['1000-nested lines', `- ${'['.repeat(999)}${']'.repeat(999)}\n`.repeat(500)],
];

for (const [name, text, error] of LIMITS) {
  test(`limits: ${name}`, () => {
    const outcome = outcomeOf(() => parseYaml(text));
    if (error === undefined) assert.doesNotMatch(outcome.slice(0, 100), /^error/);
    else assert.equal(outcome, error);
  });
}

const N = 300_000;
const numbered = (count: number, line: (i: number) => string): string =>
  Array.from({ length: count }, (_, i) => line(i)).join('');
const doubled = (count: number): string =>
  `a0: &a0 [x, x]\n${numbered(count, (i) => `a${i + 1}: &a${i + 1} [*a${i}, *a${i}]\n`)}`;

const HOSTILE: Record<string, string> = {
  'opened mappings': '{a: '.repeat(N / 4),
  'opened pairs': '[{'.repeat(N / 2),
  'question marks': '? '.repeat(N / 2),
  'mapping in mapping': 'a: '.repeat(N / 3),
  'deeper and deeper': numbered(990, (i) => `${' '.repeat(i)}a:\n`),
  'anchors and aliases': '&a *a '.repeat(N / 6),
  'many anchors': numbered(N / 10, (i) => `- &a${i} x\n`),
  'aliases that double': doubled(60),
  'one alias many times': `a: &a [x]\nb: [${'*a,'.repeat(N / 3)}]`,
  'merged again and again': `a: &a {${numbered(1000, (i) => `k${i}: 1,`)}}\n${'<<: *a\n'.repeat(N / 7)}`,
  'one word': 'x'.repeat(N),
  words: 'x '.repeat(N / 2),
  'plain lines': 'x\n'.repeat(N / 2),
  'open double quote': `"${'x\n'.repeat(N / 2)}`,
  'open single quote': `'${"''".repeat(N / 2)}`,
  escapes: `"${'\\n'.repeat(N / 2)}"`,
  keys: numbered(N / 10, (i) => `key${i}: 1\n`),
  'flow keys': `{${numbered(N / 10, (i) => `key${i}: 1,`)}}`,
  'keys that never come': `[${'a,'.repeat(N / 2)}]`,
  'wide characters in one line': `[${'😀,'.repeat(N / 3)}]`,
  'strings in a row': `[${'"a" '.repeat(N / 4)}`,
  'long key': `${'a'.repeat(N)}: x`,
  colons: ':'.repeat(N),
  spaces: ' '.repeat(N),
  'empty lines': '\n'.repeat(N),
  comments: '#\n'.repeat(N / 2),
  'empty lines in a literal': `|\n${'\n'.repeat(N)}`,
  'folded lines': `>\n${' x\n\n'.repeat(N / 4)}`,
  'long tag': `!<${'%41'.repeat(N / 3)}`,
  directives: `${numbered(N / 15, (i) => `%TAG !a${i}! x\n`)}--- a`,
  digits: '1'.repeat(N),
  'digits and underscores': '1_'.repeat(N / 2),
  exponent: `1e${'1'.repeat(N)}`,
  'forbidden character at the end': `${'a: x\n'.repeat(N / 5)}\x01`,
  'byte order marks': '\ufeff'.repeat(N),
  'byte order marks in lines': 'a: \ufeffx\n'.repeat(N / 6),
  separators: '---\n'.repeat(N / 4),
  documents: 'a: 1\n---\n'.repeat(N / 9),
  'JSON values': '{"a":1}'.repeat(N / 7),
  'opened JSON': `{"a":${'['.repeat(N)}`,
  'open JSON string': `{"a":"${'\\n'.repeat(N / 2)}`,
  'spaces after JSON': `{"a":1}${'\v'.repeat(N)}`,
};

test('hostile input is read in linear time', () => {
  for (const [name, text] of Object.entries(HOSTILE)) {
    for (const read of [parseYaml, parseYamlDocuments, splitYaml]) {
      const start = performance.now();
      outcomeOf(() => read(text) !== undefined);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 2000, `${name}: ${read.name} took ${elapsed} ms`);
    }
  }
});

test('the longest expansion that is allowed', () => {
  // 99% of up to 400,000 nodes may come from aliases.
  assert.doesNotMatch(outcomeOf(() => parseYaml(doubled(5))).slice(0, 100), /^error/);
  assert.equal(
    outcomeOf(() => parseYaml(doubled(30))),
    TOO_MANY_ALIASES,
  );
  assert.equal(
    outcomeOf(() => parseYaml('a: &a [b, *a]')),
    "error: yaml: anchor 'a' value contains itself",
  );
});

test('aliases cannot make a value deeper than a document', () => {
  const text = `a: &a ${'['.repeat(600)}${']'.repeat(600)}\nb: &b ${'['.repeat(600)}*a${']'.repeat(600)}\n`;
  assert.equal(
    outcomeOf(() => parseYaml(text)),
    TOO_DEEP,
  );
});

test('values that nest too deep are not written', () => {
  let value: unknown = 1;
  for (let i = 0; i < 5000; i++) value = [value];
  assert.equal(
    outcomeOf(() => stringifyYaml(value)),
    TOO_DEEP,
  );
});
