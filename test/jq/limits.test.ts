/** Programs written to hang, exhaust or escape the interpreter. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileJq, JqError, type JqErrorReason, type JqRunOptions } from '../../src/jq/index.ts';

/** Runs a program to its end and returns how it failed. */
function failure(program: string, input: unknown, options?: JqRunOptions): JqError {
  try {
    for (const _ of compileJq(program).run(input, options)) {
      // Only the end matters.
    }
  } catch (error) {
    assert.ok(error instanceof JqError, `${program} threw ${String(error)}`);
    assert.equal(error.code, 'EXPRESSION_INVALID');
    return error;
  }
  return assert.fail(`${program} did not fail`);
}

const LIMITED: JqErrorReason[] = ['timeout', 'budget'];

const ENDLESS: [program: string, input?: unknown][] = [
  ['repeat(.)'],
  ['[repeat(.)]'],
  ['last(repeat(.))'],
  ['def f: f; f'],
  ['def f: 1 + f; f'],
  ['def f(g): f(g | g); f(.)'],
  ['def f: ., f; [f]'],
  ['def f: (f, f); f'],
  ['last(range(1e12))'],
  ['[range(1e12)]'],
  ['reduce range(1e12) as $i (0; . + $i)'],
  ['reduce range(1e6) as $i ("x"; . + .)'],
  ['reduce range(1e6) as $i (2; . * .)'],
  ['reduce range(1e6) as $i ([0]; . + .)'],
  ['reduce range(100) as $i ([0]; [., .]) | tojson'],
  ['reduce range(100) as $i ([0]; [., .])'],
  ['reduce range(100) as $i ({}; {a: ., b: .}) | . == .'],
  ['reduce range(100) as $i ({}; .a = . | .b = .a)'],
  ['reduce range(100) as $i ([]; [., .]) | flatten'],
  ['reduce range(1e6) as $i ([]; [.])'],
  ['reduce range(1e5) as $i ([]; [.]) | tojson'],
  ['"x" * 1e9 * 1e9 | . + . | length | . * infinite | "x" * . | . + .'],
  ['"xxxxxxxxxx" * 1e8 | . + .'],
  ['[limit(100; repeat("x" * 1e7))] | add'],
  ['.[1e8] = 1 | .[2e8] = 1 | .[3e8] = 1'],
  ['until(false; .)'],
  ['while(true; .)'],
  ['until(true == false; [.] + [1])'],
  ['[recurse([.])]'],
  ['[combinations]', Array.from({ length: 40 }, () => [1, 2])],
  ['[range(300)] | [combinations(4)]'],
  ['[range(3e4)] | . - (. | map(. + 1e6))'],
  ['[range(1e5) | 0] | index([range(5e4) | 0] + [-1])'],
  ['[splits("")] | join("x")', 'a'.repeat(3e7)],
  ['test("(a*)*b")', 'a'.repeat(5e7)],
  ['test("(((a{1,30}){1,30})b)")', 'a'.repeat(1e6)],
  ['gsub("";"xxxxxxxxxx") | gsub("";"xxxxxxxxxx") | gsub("";"xxxxxxxxxx")', 'a'.repeat(1e5)],
  ['walk(repeat(.))'],
  ['label $f | repeat(.)'],
  ['try repeat(.) catch .'],
  ['first(repeat(.) | select(. == 1))'],
  ['limit(1e12; repeat(1))'],
  ['[.[] as [$a] ?// $a | repeat($a)]', [1]],
  ['"\\(repeat(.))"'],
  ['@json "\\(range(1e12))"'],
  ['[jn(1e7; range(1e12))]'],
  ['reduce range(1e12) as $i (null; strptime("%Y")?)'],
];

test('endless and oversized programs hit a limit in time', () => {
  for (const [program, input = null] of ENDLESS) {
    const start = performance.now();
    const error = failure(program, input, { timeoutMs: 150 });
    const elapsed = performance.now() - start;
    assert.ok(LIMITED.includes(error.reason), `${program}: ${error.reason} ${error.message}`);
    assert.ok(elapsed < 2000, `${program} took ${elapsed} ms`);
  }
});

test('limits are reported by kind', () => {
  const forever = 'last(repeat(.))';
  assert.equal(failure(forever, 1, { timeoutMs: 20 }).message, 'jq program timed out (20ms)');
  assert.equal(failure(forever, 1, { timeoutMs: 20 }).reason, 'timeout');
  assert.equal(failure(forever, 1, { maxSteps: 1000 }).message, 'jq program exceeded its step limit');
  assert.equal(
    failure('"x" * 1000', 1, { maxMemoryBytes: 10 }).message,
    'jq program exceeded its memory limit',
  );
  assert.equal(failure('def f: 1 + f; f', 1, { maxDepth: 100 }).message, 'jq program is nested too deeply');
});

test('a limit cannot be caught by the program', () => {
  assert.equal(failure('try last(repeat(.)) catch "caught"', 1, { maxSteps: 1000 }).reason, 'budget');
  assert.equal(failure('last(repeat(.))? // "x"', 1, { maxSteps: 1000 }).reason, 'budget');
});

test('outputs before the limit are delivered', () => {
  const outputs: unknown[] = [];
  assert.throws(() => {
    for (const output of compileJq('1, 2, last(repeat(.))').run(null, { maxSteps: 1000 }))
      outputs.push(output);
  }, JqError);
  assert.deepEqual(outputs, [1, 2]);
});

test('an endless generator can be abandoned', () => {
  const run = compileJq('range(1; infinite)').run(null);
  const outputs: unknown[] = [];
  for (const output of run) {
    outputs.push(output);
    if (outputs.length === 3) break;
  }
  assert.deepEqual(outputs, [1, 2, 3]);
  assert.deepEqual([...run], []);
});

test('deeply nested sources and values are errors, not crashes', () => {
  for (const source of [
    '['.repeat(1e5),
    `${'('.repeat(1e5)}1${')'.repeat(1e5)}`,
    `${'-'.repeat(1e5)}1`,
    `${'1 as $x | '.repeat(5e4)}1`,
    '.a'.repeat(3e5),
    `1${'+1'.repeat(3e5)}`,
    'if 1 then '.repeat(5e4),
  ]) {
    try {
      const outputs = [...compileJq(source).run(null)];
      assert.equal(outputs.length, 1);
    } catch (error) {
      assert.ok(error instanceof JqError, String(error));
    }
  }
  assert.throws(() => compileJq(' '.repeat(2e6)), /too long/);
  let deep: unknown = 1;
  for (let i = 0; i < 1e5; i++) deep = [deep];
  for (const program of [
    'tojson',
    '. == .',
    'flatten',
    '[..] | length',
    '. as [$a] | $a',
    '[paths] | length',
  ]) {
    try {
      assert.equal([...compileJq(program).run(deep, { timeoutMs: 300 })].length, 1);
    } catch (error) {
      assert.ok(error instanceof JqError, `${program}: ${String(error)}`);
    }
  }
});

test('names of Object.prototype are ordinary keys', () => {
  const one = (program: string, input: unknown): unknown => [...compileJq(program).run(input)][0];
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(one(`.${key}`, {}), null);
    assert.equal(one(`has("${key}")`, {}), false);
    assert.equal(one(`getpath(["${key}", "x"])`, {}), null);
    assert.equal(one(`{"${key}": 1} | tojson`, null), `{"${key}":1}`);
    assert.equal(one(`.${key}.polluted = 1 | tojson`, {}), `{"${key}":{"polluted":1}}`);
    assert.equal(
      one(`[{key: "${key}", value: {polluted: 1}}] | from_entries | tojson`, null),
      `{"${key}":{"polluted":1}}`,
    );
    assert.equal(
      one(`{"${key}": {polluted: 1}} * {"${key}": {b: 1}} | tojson`, null),
      `{"${key}":{"b":1,"polluted":1}}`,
    );
    assert.equal(one(`del(.${key}) | tojson`, JSON.parse(`{"${key}": 1, "a": 2}`)), '{"a":2}');
    assert.equal(one('to_entries | from_entries | tojson', JSON.parse(`{"${key}": 1}`)), `{"${key}":1}`);
    assert.throws(() => compileJq(key), /function not defined/);
    assert.throws(() => compileJq(`@${key}`).run(1).next(), /format not defined/);
  }
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('the environment of the process is not visible', () => {
  assert.deepEqual([...compileJq('env, $ENV, env.PATH').run(null)], [{}, {}, null]);
  assert.throws(() => compileJq('import "a" as a; 1'), /cannot load module: "a"/);
  assert.throws(() => compileJq('input'), /not allowed/);
});
