import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import {
  compileGlob,
  compileRegex,
  matchGlob,
  matchGlobStrict,
  matchInList,
  matchPath,
  matchRegex,
  type PatternKind,
} from '../../src/glob/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';

/** Runs our function like the oracle does: a result or an error message. */
function attempt(work: () => unknown): { result?: unknown; error?: string } {
  try {
    return { result: work() };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

test('matches the table of the original glob package', () => {
  assert.equal(matchGlob('hello', 'hello'), true);
  assert.equal(matchGlob('hell', 'hello'), false);
  assert.equal(matchGlob('hell*', 'hello'), true);
  assert.equal(matchGlob('h*', 'hello'), true);
  assert.equal(matchGlob('e*', 'hello'), false);
  assert.equal(matchGlob('e[[a*', 'e[[a*'), false);
  assert.throws(() => matchGlobStrict('e[[a*', 'e[[a*'), /unexpected end of input/);
  // The compiled pattern depends on the separators.
  assert.equal(matchGlob('a*b', 'a/b'), true);
  assert.equal(matchGlob('a*b', 'a/b', '/'), false);
});

test('matches lists like the original', () => {
  const cases: [string, string[], PatternKind, boolean][] = [
    ['test', ['test'], 'exact', true],
    ['test', ['other'], 'exact', false],
    ['test', ['some', 'other'], 'exact', false],
    ['test', [], 'exact', false],
    ['test', [''], 'exact', false],
    ['test', ['*'], 'exact', false],
    ['test', ['*'], 'glob', true],
    ['test', ['test'], 'glob', true],
    ['test', ['other*', 'te*'], 'glob', true],
    ['test', ['/'], 'regexp', false],
    ['test', ['//'], 'regexp', false],
    ['disallowed', ['/^((?!disallowed).)*$/'], 'regexp', false],
    ['allowed', ['/^((?!disallowed).)*$/'], 'regexp', true],
  ];
  for (const [item, list, kind, expected] of cases) {
    assert.equal(matchInList(list, item, kind), expected, `${kind} ${list}`);
  }
});

test('matches regular expressions like the original', () => {
  const cases: [string, string, boolean][] = [
    ['^team-[a-z]+$', 'team-foo', true],
    ['^team-[a-z]+$', 'team-1', false],
    ['^(dev|staging)$', 'staging', true],
    ['^(?!kube-).*$', 'kube-system', false],
    ['^(?!kube-).*$', 'default', true],
    ['(?<!test)-ns$', 'prod-ns', true],
    ['^(a)\\1$', 'aa', true],
    ['(?i)^PROD$', 'prod', true],
    ['([a-', 'a', false],
    // Large counts of an expression that matches nothing must not cost memory.
    ['(?:){5000000}', '', true],
    ['(?:|){5000000}', '', true],
    ['(){5000000}', '', false],
  ];
  for (const [pattern, text, expected] of cases) assert.equal(matchRegex(pattern, text), expected, pattern);
});

const GLOB_PARTS = [
  'a',
  'b',
  'ab',
  '/',
  '-',
  '*',
  '**',
  '?',
  '[ab]',
  '[!a]',
  '[a-c]',
  '[!b-z]',
  '{',
  '}',
  ',',
  '.',
];
const GLOB_ODD = [
  '\\',
  '\\*',
  '\\{',
  '[',
  ']',
  '!',
  '[]',
  '[!]',
  '[]-a]',
  '[c-a]',
  '[a\\]b]',
  '[ab-c]',
  'é',
  '😀',
  '{}',
];

function randomGlob(random: Random): string {
  const odd = random.chance(0.25);
  return Array.from({ length: random.int(9) }, () =>
    odd && random.chance(0.3) ? random.pick(GLOB_ODD) : random.pick(GLOB_PARTS),
  ).join('');
}

/** A text that is likely to match: the wildcards of the pattern are replaced. */
function textFor(pattern: string, random: Random): string {
  const filled = pattern
    .replaceAll('**', () => random.pick(['', 'a/b', 'ab']))
    .replaceAll('*', () => random.pick(['', 'a', 'ba', 'a/b']))
    .replaceAll('?', () => random.pick(['a', 'b', '/', 'é']))
    .replace(/\{([^{},]*)(,[^{}]*)?\}/g, (_, first: string) => first)
    .replace(/\[!?(.)[^\]]*\]/g, (_, first: string) => first);
  return random.chance(0.3) ? filled + random.pick(['a', '/', 'b-']) : filled;
}

test('matches random globs like the original', () => {
  const random = new Random(SEED);
  const calls = Array.from({ length: 12_000 }, () => {
    const pattern = randomGlob(random);
    const separators = random.pick(['', '', '/', '/-']);
    return { op: 'globMatch', p: { pattern, text: textFor(pattern, random), separators } };
  });
  const answers = originalAnswers('glob/glob', calls, ORACLE);
  for (const [index, { p }] of calls.entries()) {
    const actual = attempt(() => matchGlobStrict(p.pattern, p.text, p.separators));
    const expected = answers[index];
    const wanted = expected?.error === undefined ? { result: expected?.result } : { error: expected.error };
    assert.deepEqual(actual, wanted, JSON.stringify(p));
  }
});

test('matches random paths like the original', () => {
  const parts = [
    'a',
    'b',
    '/',
    '*',
    '?',
    '[ab]',
    '[^a]',
    '[a-c]',
    '\\*',
    '[',
    ']',
    '\\',
    '-',
    '[-a]',
    '[a-]',
    '.',
  ];
  const random = new Random(SEED + 1);
  const calls = Array.from({ length: 6_000 }, () => {
    const pattern = Array.from({ length: random.int(8) }, () => random.pick(parts)).join('');
    return { op: 'pathMatch', p: { pattern, text: textFor(pattern, random) } };
  });
  const answers = originalAnswers('glob/path', calls, ORACLE);
  for (const [index, { p }] of calls.entries()) {
    const actual = attempt(() => matchPath(p.pattern, p.text));
    const expected = answers[index];
    const wanted = expected?.error === undefined ? { result: expected?.result } : { error: expected.error };
    assert.deepEqual(actual, wanted, JSON.stringify(p));
  }
});

// `\P{L}` and `[^\W\d]` are left out: the library of the original has defects there, for example `\P{L}|\w`
// does not match `b` and `[^\W\d]` matches `1`.
const REGEX_ATOMS = [
  ...[
    'a',
    'b',
    '-',
    '.',
    '^',
    '$',
    '\\w',
    '\\d',
    '\\s',
    '\\b',
    '\\B',
    '[a-c]',
    '[^b]',
    '[a-z-[b]]',
    '[\\w-]',
  ],
  ...['\\-', '\\x61', '\\1', '\\k<n>', '\\Aa', 'b\\z', '\\Z', '[]a]', '\\p{Ll}', 'é', 'B'],
  ...[
    '\\Qab\\E',
    '\\R',
    '{',
    '{,2}',
    '(?#x)',
    '\\n',
    '\n',
    '[a\\-b]',
    '\\u0062',
    '\\141',
    '\\cA',
    '\\e',
    ' ',
  ],
];
const REGEX_BAD = [
  '(',
  ')',
  '[',
  '*',
  '\\',
  '\\q',
  '[b-a]',
  '[a-\\d]',
  '(?<',
  '\\2',
  '(?z)',
  'a{2,1}',
  '\\p{Zork}',
];
const REGEX_GROUPS = [
  '(',
  '(',
  '(?:',
  '(?=',
  '(?!',
  '(?<=',
  '(?<!',
  '(?>',
  '(?<n>',
  '(?i:',
  '(?s-i:',
  '(?x: ',
  "(?'n'",
];
const REGEX_REPEATS = ['*', '+', '?', '{2}', '{1,2}', '{0,}', '*?', '+?', '??', '{1,3}?', '*+', '++', '?+'];

function randomRegex(random: Random, depth: number): string {
  let text = '';
  for (let count = 1 + random.int(4); count > 0; count--) {
    // The original does not backtrack into a repeated atomic group, not even from one round to the former.
    let canRepeat = true;
    if (random.chance(0.02)) text += random.pick(REGEX_BAD);
    else if (random.chance(0.03)) text += random.pick(['(?i)', '(?m)', '(?s)', '(?n)', '(?x)']);
    else if (depth > 0 && random.chance(0.4)) {
      const group = random.pick(REGEX_GROUPS);
      canRepeat = group !== '(?>';
      text += `${group}${randomRegex(random, depth - 1)})`;
    } else text += random.pick(REGEX_ATOMS);
    if (canRepeat && random.chance(0.3)) text += random.pick(REGEX_REPEATS);
    if (random.chance(0.1)) text += '|';
  }
  return text;
}

test('matches random regular expressions like the original', () => {
  const random = new Random(SEED + 2);
  const texts = [
    '',
    'a',
    'b',
    'ab',
    'aab',
    'abab',
    'a-b',
    'ba c',
    'A',
    'aB1',
    'é',
    'a\n',
    'a\nb',
    'bbbb',
    '\r\n',
    'a{,2}',
  ];
  const calls = Array.from({ length: 12_000 }, () => ({
    op: 'regexMatch',
    p: {
      pattern: randomRegex(random, 3),
      text: random.pick(texts) + (random.chance(0.3) ? random.pick(texts) : ''),
    },
  }));
  const answers = originalAnswers('glob/regex', calls, ORACLE);
  for (const [index, { p }] of calls.entries()) {
    const actual = attempt(() => compileRegex(p.pattern).matches(p.text));
    const expected = answers[index];
    // Only whether the pattern is refused is compared: the message ends up in a log line.
    assert.deepEqual(
      actual.result,
      expected?.error === undefined ? expected?.result : undefined,
      JSON.stringify(p),
    );
  }
});

describe('cost is bounded', () => {
  const quick = (work: () => unknown): void => {
    const start = performance.now();
    work();
    assert.ok(performance.now() - start < 2_000);
  };

  test('for globs', () => {
    quick(() => compileGlob(`${'*a'.repeat(200)}b`).matches('a'.repeat(5_000)));
    quick(() => compileGlob(`${'{a*,*a}'.repeat(200)}b`, '/').matches('a'.repeat(2_000)));
    quick(() => compileGlob(`${'{'.repeat(50_000)}a${'}'.repeat(50_000)}`).matches('a'));
  });

  test('for regular expressions', () => {
    quick(() => matchRegex('^(a+)+$', `${'a'.repeat(2_000)}b`));
    quick(() => matchRegex('^(\\w|\\w\\w)*!$', 'a'.repeat(2_000)));
    quick(() => matchRegex('^(a+)+\\1b$', 'a'.repeat(300)));
    quick(() => matchRegex(`${'('.repeat(100_000)}`, 'a'));
    quick(() => matchRegex('((a{100}){100}){100}', 'a'));
  });
});
