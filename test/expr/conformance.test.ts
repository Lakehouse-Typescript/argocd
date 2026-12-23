import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadEnvs, loadRows, type Outcome, outcome } from './harness.ts';

const FILES = ['upstream', 'generated', 'systematic', 'times', 'handwritten', 'random'];

/** Expressions for which our result is different on purpose. See also `src/expr/index.ts`. */
const KNOWN_DIFFERENCES = new Map([
  // More than 12 equal elements: ours keep their order.
  ['sortBy(1..20, # % 5)', '[5, 10, 15, 20, 1, 6, 11, 16, 2, 7, 12, 17, 3, 8, 13, 18, 4, 9, 14, 19]'],
  [
    'sortBy(1..20, -(# % 3), "desc")',
    '[3, 6, 9, 12, 15, 18, 1, 4, 7, 10, 13, 16, 19, 2, 5, 8, 11, 14, 17, 20]',
  ],
]);

const messageOf = (result: Outcome): string | undefined =>
  typeof result === 'string' ? undefined : result.error;

/**
 * Error texts we do not reproduce to the letter. Both sides must be errors.
 * - `%!s(int=1)`: Go prints numbers with a verb for strings.
 * - Without the checker, some mistakes come without a place in the source. Ours always have one.
 * - Fields and methods of the time types that are not on our list.
 */
function isInexactMessage(expected: string, actual: string): boolean {
  return (
    expected.includes('%!s(') || actual.startsWith(`${expected} (`) || expected.includes('unexported field')
  );
}

const isSame = (source: string, expected: Outcome, actual: Outcome): boolean => {
  const [wanted, got] = [messageOf(expected), messageOf(actual)];
  if (wanted !== undefined && got !== undefined) return wanted === got || isInexactMessage(wanted, got);
  return actual === expected || KNOWN_DIFFERENCES.get(source) === actual;
};

// The fixtures were made with TZ=UTC; a time whose offset is that of the local zone is in the local zone.
process.env['TZ'] = 'UTC';

describe('expressions give the same results as with expr-lang', () => {
  const envs = loadEnvs();
  for (const file of FILES) {
    test(file, () => {
      const rows = loadRows(`${file}.jsonl`);
      assert.ok(rows.length > 500);
      const failures = rows.flatMap(([name, source, compiled, evaluated = compiled]) => {
        const env = envs[name];
        assert.ok(env, name);
        return [false, true].flatMap((isEval) => {
          const expected = isEval ? evaluated : compiled;
          const actual = outcome(source, env, isEval);
          return isSame(source, expected, actual) ? [] : [{ source, isEval, expected, actual }];
        });
      });
      assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${rows.length * 2} results differ`);
    });
  }
});

describe('mistakes of expr-lang that are not repeated', () => {
  const env = loadEnvs().values as Record<string, unknown>;
  const cases: [source: string, ours: string, theirs: string][] = [
    // Its loop from the end leaves values on the stack.
    ['1 + findLast(ints, # > 5)', '10', 'invalid operation: bool + int'],
    ['[word, findLast(ints, # > 5)]', '["word", 9]', '[true, 9]'],
    // So does an optional call that is skipped.
    ['one == missing?.f(1)', 'false', 'compares 1 with 1'],
    // A date in a zone needs the checker.
    [
      'date(timezone("UTC"), "2024-02-29")',
      'time.Time(2024-02-29 00:00:00 +0000 UTC)',
      'fails with expr.Eval',
    ],
  ];
  for (const [source, ours, theirs] of cases) {
    test(`${source} (theirs: ${theirs})`, () => {
      assert.equal(outcome(source, env, false), ours);
      assert.equal(outcome(source, env, true), ours);
    });
  }
});
