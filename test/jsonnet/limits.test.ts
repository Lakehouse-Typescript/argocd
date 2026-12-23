/** Hostile programs must end with an error soon, without harm for the process. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateJsonnet, JsonnetError, type JsonnetOptions } from '../../src/jsonnet/index.ts';

function failure(program: string, options: JsonnetOptions): JsonnetError {
  try {
    evaluateJsonnet('hostile.jsonnet', program, options);
  } catch (error) {
    assert.ok(error instanceof JsonnetError, `${program.slice(0, 80)}: ${error}`);
    assert.equal(error.code, 'JSONNET_FAILED');
    return error;
  }
  assert.fail(`${program.slice(0, 80)} succeeds`);
}

const LISTS = 'local f(s, n) = if n == 0 then s else f([s, s, s, s], n - 1); ';
const YAML_ALIASES = ['a: &a [x, x, x, x, x, x, x, x]']
  .concat(
    [...'bcdefgh'].map((name, i) => {
      const alias = `*${'abcdefgh'[i]}`;
      return `${name}: &${name} [${Array(8).fill(alias).join(', ')}]`;
    }),
  )
  .join('\n');

test('infinite recursion exceeds the stack', () => {
  const programs = [
    'local f(x) = f(x + 1); f(0)',
    'local f(x) = 1 + f(x + 1); f(0)',
    'local x = x; x',
    'local x = [x[0]]; x',
    '{ a: self.b, b: self.a }',
    'local o = { a: o }; o',
    'local f() = [f()]; f()',
    'local a = [a]; std.toString(a)',
    'local a = [a]; std.prune(a)',
    '{ a: super.a } + { a: self.a }',
    '{ assert self.x, x: self.y, y: self.x }',
  ];
  for (const program of programs) {
    const { reason, kind } = failure(program, { deadlineMs: 2000 });
    assert.equal(reason, 'max stack frames exceeded.', program);
    assert.equal(kind, 'runtime');
  }
  for (const program of [
    'local a = [a]; std.manifestYamlDoc(a)',
    'local a = { a: a }; std.manifestTomlEx(a, "")',
  ]) {
    const { reason } = failure(program, { deadlineMs: 2000 });
    assert.equal(reason, 'max manifest depth exceeded, possible infinite recursion', program);
  }
});

test('programs that never end run out of time', () => {
  const programs = [
    // The original crashes when it compares a list with itself this way.
    'local a = [a]; a == a',
    'local f(x) = f(x + 1) tailstrict; f(0)',
    'local fib(n) = if n < 2 then n else fib(n - 1) + fib(n - 2); fib(60)',
    'std.foldl(function(a, b) a + b, [1 for a in std.range(1, 1e5) for b in std.range(1, 1e5)], 0)',
    `${LISTS}f("lol", 30) == f("lol", 30)`,
    `${LISTS}f("lol", 30)`,
    `${LISTS}std.toString(f("lol", 30))`,
    `${LISTS}std.manifestYamlDoc(f("lol", 30))`,
    'std.length(std.set(std.range(1, 3e6), function(x) std.md5(std.toString(x))))',
  ];
  for (const program of programs) {
    const start = performance.now();
    const { kind, reason } = failure(program, { deadlineMs: 150 });
    const elapsed = performance.now() - start;
    assert.equal(kind, 'budget', `${program}: ${reason}`);
    assert.ok(elapsed < 3000, `${program} took ${elapsed} ms`);
  }
});

test('YAML documents that grow without end through aliases are refused', () => {
  const { kind, reason } = failure(`std.parseYaml(${JSON.stringify(YAML_ALIASES)})`, {});
  assert.equal(kind, 'runtime');
  assert.match(reason, /document contains excessive aliasing/);
});

test('huge arrays and strings are refused before they are created', () => {
  const programs = [
    'std.range(0, 1e9)',
    'std.length(std.range(0, 1e9))',
    'std.makeArray(1e9, function(i) i)',
    'std.repeat("x", 1e9)',
    'std.repeat([1], 1e9)',
    'std.length(std.repeat(std.repeat("abc", 1e5), 1e5))',
    'local f(s, n) = if n == 0 then s else f(s + s, n - 1); std.length(f("x", 40))',
    'local a = std.repeat("a", 1e5); std.length(std.strReplace(a, "a", a))',
    'std.length(std.join(std.repeat("x", 1e5), std.map(function(i) "", std.range(1, 1e5))))',
  ];
  for (const program of programs) {
    const start = performance.now();
    const { kind, reason } = failure(program, { deadlineMs: 5000 });
    const elapsed = performance.now() - start;
    assert.equal(kind, 'budget', `${program}: ${reason}`);
    assert.ok(elapsed < 4000, `${program} took ${elapsed} ms`);
  }
});

test('data in use is limited', () => {
  const options = { maxMemoryBytes: 16 * 2 ** 20, deadlineMs: 20_000 };
  const { reason } = failure('local f(list) = f([list, std.range(1, 1000)]) tailstrict; f([])', options);
  assert.match(reason, /^evaluation exceeds the memory limit of 16 MiB$/);
  // Garbage does not count.
  const churn = 'std.foldl(function(a, b) std.length(std.range(1, 100)), std.range(1, 20000), 0)';
  assert.equal(evaluateJsonnet('x', churn, options), '100\n');
});

test('the number of steps is limited', () => {
  const program = 'std.foldl(function(a, b) a + b, std.range(1, 100000), 0)';
  assert.equal(evaluateJsonnet('x', program), '5000050000\n');
  assert.equal(failure(program, { maxSteps: 10_000 }).reason, 'evaluation takes more than 10000 steps');
});

test('the depth of the stack can be chosen', () => {
  const program = 'local f(n) = if n == 0 then 0 else 1 + f(n - 1); f(400)';
  assert.equal(evaluateJsonnet('x', program), '400\n');
  assert.equal(failure(program, { maxStack: 100 }).reason, 'max stack frames exceeded.');
  const deep = 'local f(n) = if n == 0 then 0 else 1 + f(n - 1); f(100000)';
  assert.equal(evaluateJsonnet('x', deep, { maxStack: 200_000 }), '100000\n');
});

test('nested sources never overflow the stack of JavaScript', () => {
  const kinds: [open: string, close: string][] = [
    ['[', ']'],
    ['(', ')'],
    ['{a:', '}'],
    ['-', ''],
    ['-(', ')'],
    ['1+(', ')'],
    ['1||1&&1|1^1&1==1<1<<1+1*(', ')'],
    ['{a: super[', ']}'],
    ['{a: (', ' in super)}'],
    ['{a(x):: ', '}'],
    ['[x for x in [', ']]'],
    ['if true then ', ''],
    ['if ', ' then true else false'],
    ['local a = ', '; a'],
    ['function(x=', ') x'],
  ];
  for (const [open, close] of kinds) {
    for (const depth of [600, 50_000]) {
      const { kind, reason } = failure(`${open.repeat(depth)}1${close.repeat(depth)}`, {});
      assert.equal(kind, 'static', open);
      assert.equal(reason, 'Expressions are nested more than 500 levels deep');
    }
    for (const depth of [40, 100, 240, 499]) {
      try {
        evaluateJsonnet('x', `${open.repeat(depth)}1${close.repeat(depth)}`);
      } catch (error) {
        assert.ok(error instanceof JsonnetError && error.kind !== 'budget', `${open}: ${error}`);
      }
    }
  }
});

test('long flat programs are fine', () => {
  const size = 20_000;
  const evaluate = (program: string): string => evaluateJsonnet('x', program).replace(/\s+/g, '');
  assert.equal(evaluate(`1${'+1'.repeat(size)}`), `${size + 1}`);
  assert.equal(evaluate(`${'local x = 1; '.repeat(size)}x`), '1');
  assert.equal(evaluate(`${'assert true; '.repeat(size)}1`), '1');
  assert.equal(evaluate(`${'if false then 1 else '.repeat(size)}2`), '2');
  assert.equal(evaluate(`{}${'+{a:1}'.repeat(size)}`), '{"a":1}');
  assert.equal(evaluate(`std.length([${'1,'.repeat(size)}])`), `${size}`);
  assert.equal(evaluate(`"${'x'.repeat(size)}"`).length, size + 2);
  // A run of operator characters is one operator unless it ends in a unary one.
  const start = performance.now();
  assert.equal(failure(`1${'-'.repeat(200_000)}`, {}).kind, 'static');
  assert.ok(performance.now() - start < 2000);
});

test('nested data in text formats is limited', () => {
  assert.match(failure('std.parseJson(std.repeat("[", 20000))', {}).reason, /exceeded max depth/);
  assert.match(failure('std.parseYaml(std.repeat("[", 20000))', {}).reason, /failed to parse YAML/);
});

test('a limit cannot be caught, and later evaluations are not affected', () => {
  failure('local f(x) = f(x + 1) tailstrict; f(0)', { deadlineMs: 20 });
  failure('local f(x) = f(x + 1); f(0)', {});
  assert.equal(evaluateJsonnet('x', '1 + 1'), '2\n');
});
