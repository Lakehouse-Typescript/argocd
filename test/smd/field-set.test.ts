import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleCall } from '../../scripts/oracle.ts';
import { ElementMap } from '../../src/smd/field-set.ts';
import { FieldSet, type KeyField, keyElement, type Path, pathText } from '../../src/smd/index.ts';
import { compareElements, type PathElement, parseElement, printElement } from '../../src/smd/path.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const parse = (text: string): FieldSet => FieldSet.fromFieldsV1(JSON.parse(text));
const key = (...fields: KeyField[]): PathElement => keyElement(fields);
const named = (name: string): PathElement => key(['name', name]);

// The tables are those of structured-merge-diff's fieldpath/*_test.go.

describe('path elements', () => {
  const ordered: [a: PathElement, b: PathElement][] = [
    ['anteater', 'zebra'],
    ['capybara', key(['dog', 3])],
    ['elephant', { value: 4 }],
    ['falcon', 5],
    [key(['horse', 1]), key(['horse', 2])],
    [key(['ibex', 1]), key(['jay', 1])],
    [key(['kite', 1]), key(['kite', 1], ['kite-2', 1])],
    [key(['kite', 1]), { value: 1 }],
    [key(['kite', 1]), 5],
    [{ value: 1 }, { value: 2 }],
    [{ value: 1 }, 1],
    [1, 2],
  ];
  it('are ordered by kind and then by content', () => {
    for (const [a, b] of ordered) {
      assert.ok(compareElements(a, b) < 0 && compareElements(b, a) > 0, pathText([a, b]));
      assert.equal(compareElements(a, a), 0);
      assert.equal(compareElements(b, b), 0);
    }
  });

  const roundTrips: [text: string, element: PathElement][] = [
    ['i:0', 0],
    ['i:1234', 1234],
    ['f:', ''],
    ['f:spec', 'spec'],
    ['f:more-complicated-string', 'more-complicated-string'],
    ['f: string-with-spaces   ', ' string-with-spaces   '],
    ['k:{"name":"my-container"}', named('my-container')],
    ['k:{"name":"   name with spaces   "}', named('   name with spaces   ')],
    ['k:{"port":"8080","protocol":"TCP"}', key(['port', '8080'], ['protocol', 'TCP'])],
    ['k:{"optionalField":null}', key(['optionalField', null])],
    [
      'k:{"jsonField":{"A":1,"B":null,"C":"D","E":{"F":"G"}}}',
      key(['jsonField', { A: 1, B: null, C: 'D', E: { F: 'G' } }]),
    ],
    ['k:{"listField":["1","2","3"]}', key(['listField', ['1', '2', '3']])],
    ['v:null', { value: null }],
    ['v:"some-string"', { value: 'some-string' }],
    ['v:1234', { value: 1234 }],
    ['v:-0', { value: -0 }],
    ['v:{"some":"json"}', { value: { some: 'json' } }],
    ['v:{"some":" some  with spaces  "}', { value: { some: ' some  with spaces  ' } }],
    ['k:{"name":"app-🚀"}', named('app-🚀')],
    ['k:{"name":"app with-unicøde"}', named('app with-unicøde')],
    ['k:{"name":"你好世界"}', named('你好世界')],
    ['k:{"name":"नमस्ते दुनिया"}', named('नमस्ते दुनिया')],
    ['f:spec-🚀', 'spec-🚀'],
    ['f:spec-\\n', 'spec-\\n'],
  ];
  it('survive a round trip', () => {
    for (const [text, element] of roundTrips) {
      assert.deepEqual(parseElement(text), element);
      assert.equal(printElement(element), text);
    }
  });

  it('accept white space and escapes in JSON', () => {
    const cases: [string, PathElement][] = [
      ['v: {"some":"json"}', { value: { some: 'json' } }],
      ['k: {"name":"my-container"} ', named('my-container')],
      ['v:{"some":"json"} ', { value: { some: 'json' } }],
      ['k:{"name\\u002dcontainer":"my-container"}', key(['name-container', 'my-container'])],
      ['k:{"name\\nwith\\nnewlines":"my-container"}', key(['name\nwith\nnewlines', 'my-container'])],
      ['k:{"name-\\ud83d\\ude80":"my-container"}', key(['name-🚀', 'my-container'])],
      ['k:{"\\u4f60\\u597d":"\\u4e16\\u754c"}', key(['你好', '世界'])],
      ['v:"value\\"quoted\\""', { value: 'value"quoted"' }],
    ];
    for (const [text, element] of cases) assert.deepEqual(parseElement(text), element);
  });

  it('ignores kinds of elements that are not known', () => {
    assert.equal(parseElement('r:Hello'), undefined);
  });

  const invalid = [
    ...['', 'no-colon', 'i:index is not a number', 'i:1.23', 'i:', 'i: 0', 'i:0 ', 'v', 'k', 'f', 'i'],
    ...['v:invalid json', 'v:', 'k:invalid json', 'k:{"name":invalid}', 'v:{"some":" \\x41"}'],
    ...['v:{"a":"b"', 'k:{"a":"b"', 'v:{"some":"json"} {"other":"json"}', 'v:{"some":"json"} garbage'],
    ...['k:{"name":"my-container"} {"other":"my-container"}', 'k:{"name":"my-container"} garbage'],
  ];
  it('rejects invalid elements', () => {
    for (const text of invalid) assert.throws(() => parseElement(text), { code: 'INVALID_ARGUMENT' }, text);
  });
});

describe('paths', () => {
  it('are printed for people', () => {
    const cases: [Path, string][] = [
      [['foo', 1], '.foo[1]'],
      [['foo', 'bar', 1, 'baz'], '.foo.bar[1].baz'],
      [['foo', key(['a', 'b'], ['c', 1], ['d', 1.5], ['e', true])], '.foo[a="b",c=1,d=1.5,e=true]'],
      [
        ['foo', { value: 'b' }, { value: 5 }, { value: false }, { value: 2.75 }],
        '.foo[="b"][=5][=false][=2.75]',
      ],
      [['spec', 'apps', named('app-🚀'), 'container', 'image'], '.spec.apps[name="app-🚀"].container.image'],
      [['spec', 'field with space'], '.spec.field with space'],
      [['spec', 'apps', { value: 'app with "quotes"' }], '.spec.apps[="app with \\"quotes\\""]'],
    ];
    for (const [path, text] of cases) assert.equal(pathText(path), text);
  });
});

describe('ElementMap', () => {
  it('keeps one value for each element', () => {
    const map = new ElementMap<string | number>();
    assert.equal(map.get('onion'), undefined);
    map.set('chive', 2);
    map.set('carrot', 'knife');
    assert.equal(map.has('onion'), false);
    assert.equal(map.get('carrot'), 'knife');
    assert.equal(map.get('chive'), 2);
    map.set('carrot', 'fork');
    assert.equal(map.get('carrot'), 'fork');
    assert.deepEqual(map.elements, ['carrot', 'chive']);
  });
});

describe('FieldSet', () => {
  const letters = [...'abcdef'].map((letter): KeyField => [letter, 'a']);
  const sample = new FieldSet(
    ['foo', 0, 'bar', 'baz'],
    ['foo', 0, 'bar'],
    ['foo', 0],
    ['foo', 1, 'bar', 'baz'],
    ['foo', 1, 'bar'],
    ['qux', named('first')],
    ['qux', named('first'), 'bar'],
    ['qux', named('second'), 'bar'],
    ['canonicalOrder', key(...letters)],
  );

  it('knows its members', () => {
    const cases: [Path, boolean][] = [
      [['qux', named('second')], false],
      [['qux', named('second'), 'bar'], true],
      [['qux', named('first')], true],
      [['xuq', named('first')], false],
      [['foo', 0], true],
      [['foo', 0, 'bar'], true],
      [['foo', 0, 'bar', 'baz'], true],
      [['foo', 1], false],
      [['foo', 1, 'bar'], true],
      [['foo', 1, 'bar', 'baz'], true],
      [['canonicalOrder', key(...letters.toReversed())], true],
      [[], false],
    ];
    for (const [path, expected] of cases) assert.equal(sample.has(path), expected, pathText(path));
    assert.equal(new FieldSet([]).has([]), false);
  });

  it('visits every path once', () => {
    const copy = new FieldSet();
    let count = 0;
    sample.forEach((path) => {
      assert.equal(copy.size, count);
      assert.equal(copy.isEmpty, count === 0);
      copy.insert(path);
      count++;
    });
    assert.ok(copy.equals(sample));
    assert.equal(new FieldSet(['foo', named('first')]).toString(), '.foo[name="first"]');
  });

  it('compares sets', () => {
    const cases: [Path[], Path[], boolean][] = [
      [[['foo']], [['bar']], false],
      [[['foo']], [['foo']], true],
      [[], [[0, 'foo']], false],
      [[[1, 'foo']], [[0, 'foo']], false],
      [[[1, 'foo']], [[1, 'foo', 'bar']], false],
      [[[0], [1]], [[1], [0]], true],
      [
        [
          ['foo', 0],
          ['foo', 1],
        ],
        [
          ['foo', 1],
          ['foo', 0],
        ],
        true,
      ],
      [
        [['foo', 0], ['foo'], ['bar', 'baz'], ['qux', named('first')]],
        [['foo', 1], ['bar', 'baz'], ['bar'], ['qux', named('second')]],
        false,
      ],
    ];
    for (const [a, b, equal] of cases) assert.equal(new FieldSet(...a).equals(new FieldSet(...b)), equal);
  });

  it('joins sets', () => {
    const a: Path[] = [
      ['foo', 0],
      ['foo'],
      ['bar', 'baz'],
      ['qux', named('first')],
      ['parent', 'child', 'x'],
    ];
    const b: Path[] = [['foo', 1], ['bar', 'baz'], ['bar'], ['qux', named('second')], ['parent', 'child']];
    assert.ok(new FieldSet(...a).union(new FieldSet(...b)).equals(new FieldSet(...a, ...b)));
  });

  it('intersects and subtracts sets', () => {
    const first = named('first');
    const a = new FieldSet(
      ...[['a0'], ['a1'], ['foo', 0], ['foo', 1], ['b0', first], ['b1', first], ['bar', 'c0']],
      ['cp', first, 'child'],
    );
    const b = new FieldSet(
      ...[['a1'], ['a2'], ['foo', 1], ['foo', 2], ['b1', first], ['b2', first], ['bar', 'c2'], ['cp', first]],
    );
    const both = new FieldSet(['a1'], ['foo', 1], ['b1', first]);
    const onlyA = new FieldSet(['a0'], ['foo', 0], ['b0', first], ['bar', 'c0'], ['cp', first, 'child']);
    const onlyB = new FieldSet(['a2'], ['foo', 2], ['b2', first], ['bar', 'c2'], ['cp', first]);
    assert.ok(a.intersection(b).equals(both));
    assert.ok(a.difference(b).equals(onlyA));
    assert.ok(b.difference(a).equals(onlyB));
    assert.ok(a.union(b).difference(onlyA.union(onlyB)).equals(both));
  });

  it('subtracts paths, or paths and all below them', () => {
    const ab: Path[] = [
      ['a', 'aa', 'aab'],
      ['a', 'ab', 'aba'],
    ];
    const cases: [a: Path[], b: Path[], difference: Path[], recursive: Path[]][] = [
      [[['a']], [['a']], [], []],
      [[['a', 'b', 'c']], [['a', 'b', 'c']], [], []],
      [
        [
          ['a', 'b', 'c'],
          ['b', 'b', 'c'],
        ],
        [['a', 'b', 'c']],
        [['b', 'b', 'c']],
        [['b', 'b', 'c']],
      ],
      [[['a']], [['a', 'aa']], [['a']], [['a']]],
      [[['a', 'b', 'c']], [['a']], [['a', 'b', 'c']], []],
      [ab, [['a', 'aa']], ab, [['a', 'ab', 'aba']]],
      [ab, [['a']], ab, []],
    ];
    for (const [a, b, difference, recursive] of cases) {
      const [left, right] = [new FieldSet(...a), new FieldSet(...b)];
      assert.ok(left.difference(right).equals(new FieldSet(...difference)));
      assert.ok(left.recursiveDifference(right).equals(new FieldSet(...recursive)));
    }
  });
});

describe('FieldsV1', () => {
  it('prints sorted elements and keeps them', () => {
    const golden = [
      String.raw`{"f:aaa":{},"f:aab":{},"f:aac":{},"f:aad":{},"f:aae":{},"f:aaf":{},"k:{\"name\":\"first\"}":{},"k:{\"name\":\"second\"}":{},"k:{\"port\":443,\"protocol\":\"tcp\"}":{},"k:{\"port\":443,\"protocol\":\"udp\"}":{},"v:1":{},"v:2":{},"v:3":{},"v:\"aa\"":{},"v:\"ab\"":{},"v:true":{},"i:1":{},"i:2":{},"i:3":{},"i:4":{}}`,
      String.raw`{"f:spec":{".":{},"f:apps":{".":{},"k:{\"name\":\" app-💻\"}":{".":{},"f:container":{".":{},"f:image":{},"f:name":{},"f:ports":{".":{},"k:{\"name\":\"port 🔑\"}":{".":{},"f:containerPort":{},"f:name":{}}}},"f:name":{}},"k:{\"name\":\" app-🚀\"}":{".":{},"f:container":{".":{},"f:image":{},"f:name":{},"f:ports":{".":{},"k:{\"name\":\"port-✅ \"}":{".":{},"f:containerPort":{},"f:name":{}}}},"f:name":{}}}}}`,
    ];
    for (const text of golden) assert.equal(parse(text).toFieldsV1(), text);
    const reversed = Object.fromEntries(Object.entries(JSON.parse(golden[0]!)).reverse());
    assert.equal(FieldSet.fromFieldsV1(reversed).toFieldsV1(), golden[0]);
    assert.equal(
      parse(String.raw`{"k:{ \"b\":1, \"a\":2}":{},"v: 3":{}}`).toFieldsV1(),
      String.raw`{"k:{\"a\":2,\"b\":1}":{},"v:3":{}}`,
    );
  });

  it('drops unknown elements and accepts null', () => {
    assert.equal(parse('{"f:aaa":{},"r:aab":{}}').toFieldsV1(), '{"f:aaa":{}}');
    assert.ok(parse('null').isEmpty);
  });

  it('rejects values of another type', () => {
    for (const text of ['[]', '42', '"hi"', '{"f:a":1}', '{"f:a":[]}', '{"":{}}', '{"x":{}}', '{":":{}}'])
      assert.throws(() => parse(text), { code: 'INVALID_ARGUMENT' }, text);
  });
});

/** Text of a random set, in any order and also with elements that Go writes in another way. */
function randomFields(random: Random, depth = 0): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const elements = [
    ...['f:a', 'f:b', 'f:c', 'f:', 'f:<é>&"\\\u2028', 'f:\b\f\n\t\u007f\u0001', 'r:x', '.', '.'],
    ...['k:{"name":"a"}', 'k:{"name":"b"}', 'k:{"port":80,"name":"a"}', 'k:{"port":80.0}', 'k:{}', 'k:null'],
    ...['k:{"<a>":"<\\b\\u2028>","n":[1,{"b":null}]}', 'v:"a"', 'v:"<"', 'v:1', 'v:1.0', 'v:true', 'v:null'],
    ...['v:1e21', 'v:1e-7', 'v:9007199254740993', 'v:0.1', 'v:1e20', 'v:[1,"a"]', 'v:{"b":1}'],
    ...[
      'v:{"a":2}',
      'v:[]',
      'v:{}',
      'v:[1]',
      'i:0',
      'i:1',
      'i:-1',
      'i:+1',
      'i:10',
      'i:2',
      'f:\ud83d\ude00',
      'f:\uffee',
    ],
  ];
  for (let i = random.int(6 - depth); i >= 0; i--) {
    result[random.pick(elements)] = depth < 3 && random.chance(0.6) ? randomFields(random, depth + 1) : {};
  }
  return random.chance(0.03) ? (null as unknown as Record<string, unknown>) : result;
}

it('agrees with the original on random sets', () => {
  const random = new Random(SEED);
  const errors = [
    '{"f:a":1}',
    '{"f:a":"x"}',
    '{"f:a":[]}',
    '{"x":{}}',
    '{"xy":{}}',
    '{"k:[1]":{}}',
    '{"k:1":{}}',
    '{"i:x":{}}',
    '{"i:":{}}',
    '{"i: 1":{}}',
    '{"i:1.5":{}}',
    '[]',
    '1',
    'null',
    '{"f:a":{"i:x":{}}}',
  ];
  const calls: OracleCall[] = errors.map((A) => ({ op: 'sets', p: { A, B: '{}' } }));
  for (let i = 0; i < (process.env.SEED ? 3000 : 300); i++) {
    const text = (): string => JSON.stringify(randomFields(random));
    calls.push({ op: 'sets', p: { A: text(), B: text() } });
  }
  const answers = originalAnswers('smd/sets', calls, '/opt/oracle/bin/oracle-smd');
  calls.forEach(({ p }, i) => {
    const { A, B } = p as { A: string; B: string };
    const answer = answers[i]!;
    let result: unknown;
    try {
      const a = parse(A);
      const b = parse(B);
      result = {
        print: a.toFieldsV1(),
        text: a.toString(),
        empty: a.isEmpty,
        size: a.size,
        equals: a.equals(b),
        union: a.union(b).toFieldsV1(),
        intersection: a.intersection(b).toFieldsV1(),
        difference: a.difference(b).toFieldsV1(),
        recursiveDifference: a.recursiveDifference(b).toFieldsV1(),
      };
    } catch (error) {
      // The rest of the original's message quotes the text around the problem.
      const known = answer.error?.replace(/, error found in #.*/s, '');
      assert.equal((error as Error).message, known, A);
      return;
    }
    assert.deepEqual(result, answer.result, A);
  });
});
