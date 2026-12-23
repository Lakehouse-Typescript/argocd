import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import { compileJq, JqError, type JqErrorReason } from '../../src/jq/index.ts';

const all = (program: string, input: unknown = null): unknown[] => [...compileJq(program).run(input)];

function caught(run: () => unknown): JqError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof JqError);
    assert.ok(error instanceof ArgoError);
    assert.equal(error.code, 'EXPRESSION_INVALID');
    return error;
  }
  return assert.fail('no error');
}

test('a program can be run many times', () => {
  const program = compileJq('.a[]');
  assert.equal(program.expression, '.a[]');
  assert.deepEqual([...program.run({ a: [1, 2] })], [1, 2]);
  assert.deepEqual([...program.run({ a: [] })], []);
  const [first, second] = [program.run({ a: [1, 2] }), program.run({ a: [3, 4] })];
  assert.deepEqual([first.next().value, second.next().value, first.next().value], [1, 3, 2]);
});

test('errors carry their reason, message and value', () => {
  const cases: [program: string, input: unknown, reason: JqErrorReason, message: RegExp, value?: unknown][] =
    [
      ['this is not( valid jq', null, 'syntax', /^unexpected token "is"$/],
      ['del(.a == "x)', null, 'syntax', /^unterminated string literal$/],
      ['', null, 'compile', /^missing query \(try "\."\)$/],
      ['keys_unsorted', null, 'compile', /^function not defined: keys_unsorted\/0$/],
      ['nothing', null, 'compile', /^function not defined: nothing\/0$/],
      ['$nothing', null, 'compile', /^variable not defined: \$nothing$/],
      ['.a', [1], 'runtime', /^expected an object but got: array \(\[1\]\)$/],
      ['.[]', 'x', 'runtime', /^cannot iterate over: string \("x"\)$/],
      ['error({a: 1})', null, 'runtime', /^error: \{"a":1\}$/, { a: 1 }],
      ['halt_error', 'bye', 'halt', /./, 'bye'],
    ];
  for (const [program, input, reason, message, value] of cases) {
    const error = caught(() => all(program, input));
    assert.equal(error.reason, reason, program);
    assert.match(error.message, message);
    if (value !== undefined) assert.deepEqual(error.value, value);
  }
});

test('inputs are not modified', () => {
  const freeze = (value: unknown): unknown => {
    if (typeof value === 'object' && value !== null) {
      Object.freeze(value);
      Object.values(value).forEach(freeze);
    }
    return value;
  };
  const input = freeze({ a: [3, 1, { b: [1, 2, 3] }], c: { d: 1, e: { f: 2 } } });
  const before = JSON.stringify(input);
  for (const program of [
    'del(.a[2].b[0], .c.d)',
    '.a[2].b[1:] = [9]',
    '.a[2].b += [4] | .a[2].b += [5]',
    '.c.e |= with_entries(.value += 1)',
    '(.. | numbers) |= . + 1',
    'reduce range(5) as $i (.; .a[$i] = $i)',
    '.a | sort, reverse, unique, flatten, (.[0] = 1)',
    'to_entries | from_entries',
    'walk(if type == "array" then sort else . end)',
    '. * {c: {e: {f: 3}}}',
    'delpaths([["a", 0], ["c"]])',
  ]) {
    all(program, input);
    assert.equal(JSON.stringify(input), before, program);
  }
});

test('changing an output does not change later runs or the input', () => {
  const program = compileJq('[1, {a: [2]}], .x');
  const input = { x: { y: 1 } };
  const [constant] = [...program.run(input)] as [unknown[]];
  constant.push('changed');
  (constant[1] as { a: unknown[] }).a.push('changed');
  assert.deepEqual([...program.run(input)][0], [1, { a: [2] }]);
});

test('integers beyond 2^53 are bigints', () => {
  const big = 123456789012345678901234567890n;
  assert.deepEqual(all('., . + 1, -., (. | tostring), . == . + 1, . > 1', big), [
    big,
    big + 1n,
    -big,
    '123456789012345678901234567890',
    false,
    true,
  ]);
  assert.deepEqual(all('9007199254740991 + 1, 9007199254740993 - 2'), [9007199254740992n, 9007199254740991]);
  assert.deepEqual(all('{a: 123456789012345678901} | .a'), [123456789012345678901n]);
  assert.deepEqual(all('[.[] | . / 2]', [2n ** 64n, 3n]), [[2n ** 63n, 1.5]]);
  assert.deepEqual(all('sort, unique, index(9007199254740993)', [9007199254740993n, 1, 9007199254740993n]), [
    [1, 9007199254740993n, 9007199254740993n],
    [1, 9007199254740993n],
    0,
  ]);
});

test('a decoded number keeps its spelling only while it stays inside the program', () => {
  assert.deepEqual(all('fromjson | tojson, .', '[1.0,1e2,{"a":0.50}]'), [
    '[1.0,1e2,{"a":0.50}]',
    [1, 100, { a: 0.5 }],
  ]);
  assert.deepEqual(all('fromjson | .[0] + 1, (.[0] | type), (map(. * 1) | tojson)', '[1.0,1e2]'), [
    2,
    'number',
    '[1,100]',
  ]);
  assert.deepEqual(caught(() => all('fromjson | error', '[1.0]')).value, [1]);
});

test('a float without a fraction is an integer', () => {
  // gojq multiplies floats here and overflows.
  const [product] = all('reduce range(1; 201) as $i (1; . * $i) | . * 1.0 | tostring | length');
  assert.equal(product, 375);
});

test('object keys are visited in sorted order', () => {
  assert.deepEqual(all('keys, [.[]], (to_entries | map(.key))', { b: 1, a: 2, é: 3, B: 4 }), [
    ['B', 'a', 'b', 'é'],
    [4, 2, 1, 3],
    ['B', 'a', 'b', 'é'],
  ]);
});

test('a deletion in a large object is fast', () => {
  const containers = Array.from({ length: 5000 }, (_, i) => ({
    name: `c${i}`,
    image: 'x'.repeat(60),
    env: [{ name: 'A', value: 'x'.repeat(60) }],
  }));
  const input = { spec: { template: { spec: { containers } } } };
  const program = compileJq('del(.spec.template.spec.containers[] | select(.name == "c17"))');
  const start = performance.now();
  for (let i = 0; i < 20; i++) {
    const [output] = [...program.run(input)] as [typeof input];
    assert.equal(output.spec.template.spec.containers.length, 4999);
  }
  assert.ok(performance.now() - start < 2000);
  assert.equal(containers.length, 5000);
});
