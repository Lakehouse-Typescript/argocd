/** Expressions made to use up time or memory must fail soon with an ExprError. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { compileExpr, ExprError } from '../../src/expr/index.ts';

const MAX_MILLISECONDS = 5_000;
const runExtendedTests = process.env.RUN_EXTENDED_TESTS === '1';

function fails(source: string, env: Record<string, unknown> = {}): void {
  const start = performance.now();
  assert.throws(
    () => compileExpr(source).evaluate(env, { maxSteps: 2_000_000 }),
    (error) => error instanceof ExprError && error.reason === 'budget',
  );
  assert.ok(performance.now() - start < MAX_MILLISECONDS, 'takes too long');
}

const ones = Array.from({ length: 5000 }, () => 1);
const text = 'a'.repeat(100_000);

describe('limits of evaluation', { skip: !runExtendedTests }, () => {
  const cases: [name: string, source: string, env?: Record<string, unknown>][] = [
    ['huge range', '1..1000000000000'],
    ['range that is just too large', '0..1000000'],
    ['many ranges', 'map(1..10000, 1..10000)'],
    ['nested loops', 'all(1..9999, {let a = #; all(1..9999, # != -a)})'],
    ['nested loops that keep nothing', 'count(1..5000, {count(1..5000, # > 0) > 0})'],
    ['large repeat', 'repeat("a", 1000001)'],
    ['repeat of repeat', 'repeat(repeat("a", 1000), 1000)'],
    ['doubling a text', 'reduce(1..60, #acc + #acc, "aaaaaaaa")'],
    [
      'growing a text',
      'reduce(1..100000, #acc + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "")',
    ],
    ['growing by join', 'reduce(1..60, join([#acc, #acc], ","), "aaaaaaaa")'],
    ['growing by replace', 'reduce(1..60, replace(#acc, "a", "aaaaaaaa"), "aaaaaaaa")'],
    ['growing by upper', 'reduce(1..60, upper(#acc) + lower(#acc), "aaaaaaaa")'],
    ['growing by string', 'reduce(1..60, string([#acc, #acc]), "aaaaaaaa")'],
    ['growing by toJSON', 'reduce(1..60, toJSON([#acc, #acc]), "")'],
    ['growing by toBase64', 'reduce(1..200, toBase64(#acc), "aaaaaaaa")'],
    ['printing a shared tree', 'string(reduce(1..60, [#acc, #acc], 1))'],
    ['encoding a shared tree', 'toJSON(reduce(1..60, [#acc, #acc], 1))'],
    ['flattening a shared tree', 'flatten(reduce(1..60, [#acc, #acc], 1))'],
    ['comparing shared trees', 'reduce(1..60, [#acc, #acc], 1) == reduce(1..60, [#acc, #acc], 1)'],
    ['largest number of a shared tree', 'max(reduce(1..60, [#acc, #acc], 1))'],
    ['mean of a shared tree', 'mean(reduce(1..60, [#acc, #acc], 1))'],
    ['median of a shared tree', 'median(reduce(1..60, [#acc, #acc], 1))'],
    ['doubling an array', 'reduce(1..60, concat(#acc, #acc), [1])'],
    ['quadratic uniq', 'uniq(map(1..100000, -#))'],
    ['searching in many arrays', 'none(2..100000, # in ones)', { ones }],
    ['searching a long text', 'all(1..100000, not (text contains "ab"))', { text }],
    ['splitting a long text', 'all(1..100000, len(split(text, "")) > 0)', { text }],
    ['matching a long text', 'all(1..100000, not (text matches "(a|aa)+b"))', { text }],
    ['expensive pattern', 'text matches "(a{0,50}){0,20}b"', { text }],
    ['parsing much JSON', 'all(1..100000, fromJSON(text) != nil)', { text: JSON.stringify(ones) }],
    ['sorting often', 'all(1..100000, len(sort(ones)) > 0)', { ones }],
    ['measuring a long text', 'all(1..1000000 - 1, len(text) > 0)', { text }],
    ['slicing a long text', 'all(1..100000, len(text[1:]) > 0)', { text }],
    ['reading bytes of a long text', 'all(1..100000, text[#] > 0)', { text: `é${text}` }],
    ['visiting bytes of a long text', 'all(1..100, all(text, # > 0))', { text: `é${text}` }],
    ['comparing long texts', 'all(1..100000, text == other)', { text, other: `${text.slice(1)}a` }],
    [
      'sorting long texts',
      'all(1..1000, len(sort(texts)) > 0)',
      {
        texts: Array(500)
          .fill(0)
          .map((_, i) => text + i),
      },
    ],
    ['measuring a large map', 'all(1..999998, len(ones) > 0)', { ones: { ...ones } }],
    ['printing a tree in an error', 'missing[reduce(1..60, [#acc, #acc], 1)]'],
    ['pairs as keys', 'reduce(1..60, toPairs(fromPairs([[#acc, #acc]]))[0], toPairs({a: 1})[0])'],
    ['trimming a long text', 'all(1..100000, trim(text, "b") != "")', { text }],
  ];
  for (const [name, source, env] of cases) test(name, () => fails(source, env));

  test('a range whose size overflows is empty, as in Go', () => {
    assert.deepEqual(compileExpr('-9223372036854775807..9223372036854775806').evaluate(), []);
  });

  test('can be set', () => {
    const program = compileExpr('map(1..100, #)');
    assert.equal((program.evaluate({}, { memoryBudget: 1000 }) as unknown[]).length, 100);
    assert.throws(() => program.evaluate({}, { memoryBudget: 150 }), /memory budget exceeded/);
    assert.throws(() => program.evaluate({}, { maxSteps: 50 }), { reason: 'budget' });
  });

  test('stop an endless looking expression soon by default', () => {
    const start = performance.now();
    assert.throws(() => compileExpr('string(reduce(1..60, [#acc, #acc], 1))').evaluate(), {
      reason: 'budget',
    });
    assert.ok(performance.now() - start < MAX_MILLISECONDS, 'takes too long');
  });

  test('do not get in the way of ordinary work', () => {
    const resources = Array.from({ length: 5000 }, (_, i) => ({
      kind: i % 7 === 0 ? 'Deployment' : 'ConfigMap',
      name: `resource-${i}`,
      health: { status: i % 100 === 0 ? 'Degraded' : 'Healthy' },
    }));
    const source = `resources | filter(.health.status != 'Healthy') | map(.kind + '/' + .name) | join(', ')`;
    assert.equal((compileExpr(source).evaluate({ resources }) as string).split(', ').length, 50);
  });
});

describe('limits of compilation', { skip: !runExtendedTests }, () => {
  const nested = (open: string, close: string, count: number): string =>
    `${open.repeat(count)}1${close.repeat(count)}`;
  const cases: [name: string, source: string][] = [
    ['nested parentheses', nested('(', ')', 100_000)],
    ['nested arrays', nested('[', ']', 100_000)],
    ['nested maps', nested('{a:', '}', 100_000)],
    ['nested calls', nested('f(', ')', 100_000)],
    ['nested predicates', nested('map([1],', ')', 100_000)],
    ['nested conditions', nested('true ? 1 : ', '', 100_000)],
    ['unary operators', nested('-', '', 100_000)],
    ['words for not', nested('not ', '', 100_000)],
    ['powers', nested('1 ** ', '', 100_000)],
    ['variables', nested('let a = 1; ', '', 100_000)],
  ];
  for (const [name, source] of cases) {
    test(name, () => {
      const start = performance.now();
      assert.throws(() => compileExpr(source), ExprError);
      assert.ok(performance.now() - start < MAX_MILLISECONDS, 'takes too long');
    });
  }

  const long: [name: string, source: string][] = [
    ['sums', nested('1 + ', '', 100_000)],
    ['members', `a${'.a'.repeat(100_000)}`],
    ['pipes', `1${' | abs()'.repeat(100_000)}`],
    ['items', `[${'1,'.repeat(100_000)}]`],
    ['comparisons', nested('1 < ', '', 100_000)],
    ['steps', nested('1; ', '', 100_000)],
  ];
  for (const [name, source] of long) {
    test(`too many ${name}`, () => {
      assert.throws(() => compileExpr(source), /exceeds maximum allowed nodes/);
    });
  }

  test('long but fine', () => {
    assert.equal(compileExpr(nested('1 + ', '', 1000)).evaluate(), 1001);
    assert.equal(compileExpr(`"a" in [${'"b", '.repeat(5000)} "a"]`).evaluate(), true);
    assert.equal(compileExpr(nested('(', ')', 200)).evaluate(), 1);
  });

  test('of length', () => {
    assert.throws(() => compileExpr(`"${'a'.repeat(1_000_000)}"`), { reason: 'budget' });
  });

  test('data nested deeply', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    for (const source of ['string(d)', 'toJSON(d)', 'flatten(d)', 'max(d)', 'd == [d]', 'd in [[d]]']) {
      assert.throws(() => compileExpr(source).evaluate({ d: deep }), ExprError, source);
    }
  });
});
