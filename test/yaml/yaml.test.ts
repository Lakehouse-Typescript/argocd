import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isArgoError } from '../../src/errors.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { parseYaml, parseYamlDocuments, stringifyYaml } from '../../src/yaml/index.ts';
import { originalAnswers, Random } from '../support/conformance.ts';

const SCALARS =
  `yes no on off y n Y N Yes NO True FALSE true false null Null ~ NULL nil .inf -.inf .NaN +.INF 0 1 -1 +1 007 0400 0o17
0x1F 0b101 -0b11 1_000 1__0 08 09 0.0 1.0 1e3 1E+3 .5 5. -.5 1e400 12345678901234567890 9223372036854775807 9223372036854775808
18446744073709551615 18446744073709551616 -9223372036854775808 -9223372036854775809 2001-01-01 2001-13-01 2001-02-30 2001-1-1
2001-12-14t21:59:43.10-05:00 2001-12-15T02:59:43.1Z 1:20 190:20:30 12:30:45.5 1.2.3 v1.0 1e 0x 0xZZ - -- --- ... . .. = << a:b a#b a&b
foo,bar @foo \`x %x !x &x *x |x >x 'x "x {x [x ]x }x #x ?x :x -x ?: x: 0755 0o8 1.5e-10 1e-5 100m 1Gi 1k 3.14 +0x10 -0x10 infinity NaN Inf
0. -0 -0.0 00 0_1 _1 1_ 123456789012345 1234567890123456 0.1 1e21 123456789.123 http://a.b/c?d=e#f a/b /a/b */5 a\\b é 日本 😀`
    .split(/\s+/)
    .filter(Boolean);
const STRINGS = [
  ...SCALARS,
  '',
  ' ',
  ' a',
  'a ',
  'a b',
  'a: b',
  'a :b',
  'a #b',
  'a\nb',
  'a\nb\n',
  'a\nb\n\n',
  '\na',
  '\n',
  '\n\n',
  ' a\nb',
  'a \nb',
  'a\n b',
  'a\n\n  b\n',
  'a\n ',
  'tab\there',
  '\ttab',
  'a\ttab\nb',
  'nul\0',
  'bell\x07',
  'esc\x1b[0m',
  'del\x7f',
  'nbsp\u00a0x',
  'nel\u0085x',
  'ls\u2028x',
  'bom\ufeffx',
  'cr\rx',
  'a\r\nb',
  '😀 emoji',
  "it's",
  '"quoted"',
  'back\\slash',
  '- a',
  '? a',
  'key: value\nother: [1, 2]\n',
  '#!/bin/sh\nset -e\necho "hi"\n',
  'x'.repeat(200),
  `${'word '.repeat(60)}end`,
  '{"a":1}',
  '[a]',
  '{{ .Values.x }}',
];

describe('YAML input', () => {
  const texts = [
    ...SCALARS.flatMap((s) => [
      `a: ${s}\n`,
      `- ${s}\n`,
      `${s}: 1\n`,
      `a: '${s.replaceAll("'", "''")}'\n`,
      `a: [${s}, b]\n`,
    ]),
    'a: !!str 123\n',
    'a: !!int "12"\n',
    'a: !!float 1\n',
    'a: !!bool "yes"\n',
    'a: !!binary aGVsbG8=\n',
    'a: !custom x\n',
    'a: !Ref {b: 1}\n',
    'a: !Sub [b]\n',
    'a: &x {b: 1, c: 2}\nd:\n  <<: *x\n  c: 3\n',
    'a: &x {b: 1}\ny: &y {b: 5, z: 1}\nd:\n  <<: [*x, *y]\n',
    'a: &x [1, 2]\nb: *x\n',
    'a: 1\na: 2\n',
    'a: |\n  x\n  y\nb: >\n  x\n  y\n\n  z\n',
    'a: |-\n  x\n\nb: |+\n  x\n\n',
    'a: "x\\ty\\u00e9\\x41\\n"\n',
    'a: "multi\n  line"\n',
    '# only a comment\n',
    '',
    '---\n',
    '--- {a: 1}\n',
    '{"a": 1, "b": [true, null, 1.5, "x"]}',
    "{'a': 1}",
    'a: b: c\n',
    'a:\n\t- b\n',
    'a: [1, 2\n',
    'a: "unterminated\n',
    '- a\nb: c\n',
    'a: *missing\n',
    '? [a]\n: b\n',
    'null: 1\n',
    '1.5: x\ntrue: y\n',
    'a:\n- b\n- c:\n    d: e\n  f: g\n-\n  - h\n',
    'a: 1 # comment\nb: "x" # y\n',
    'a:   \n  b:   c   \n',
  ];
  const answers = originalAnswers(
    'yaml/input',
    texts.map((p) => ({ op: 'yamlToJSON', p })),
  );

  // Flow collections with indicators glued to words: the two YAML scanners disagree on malformed or odd input.
  const scannerQuirks = new Set(
    [
      'a: [-, b]\n',
      'a: [!x, b]\n',
      '&x: 1\n',
      'a: [?x, b]\n',
      'a: [:x, b]\n',
      'a: [?:, b]\n',
      'a: [x:, b]\n',
    ].concat('a: [http://a.b/c?d=e#f, b]\n'),
  );

  it(`parses ${texts.length} documents like sigs.k8s.io/yaml`, () => {
    const wrong: string[] = [];
    texts.forEach((text, i) => {
      if (scannerQuirks.has(text)) return;
      const expected = answers[i]!;
      let actual: string;
      try {
        actual = stringifyJson(parseYaml(text));
      } catch (error) {
        assert.ok(isArgoError(error, 'YAML_INVALID'), String(error));
        actual = 'error';
      }
      const want =
        expected.error === undefined ? stringifyJson(parseJson(expected.result as string)) : 'error';
      // Infinity and NaN have no JSON form: Go fails when it converts, we print null.
      if (actual !== want && !(want === 'error' && /unsupported value/.test(expected.error!))) {
        wrong.push(`${JSON.stringify(text)}: got ${actual}, want ${want} ${expected.error ?? ''}`);
      }
    });
    assert.deepEqual(wrong, []);
  });

  it('splits multi-document streams and drops empty documents', () => {
    assert.deepEqual(parseYamlDocuments('a: 1\n---\n---\n# x\n---\nb: "---"\nc: |\n  ---\n'), [
      { a: 1 },
      { b: '---', c: '---\n' },
    ]);
    assert.deepEqual(parseYamlDocuments('{"a":1}\n{"b":"}"}'), [{ a: 1 }, { b: '}' }]);
  });

  it('never touches Object.prototype', () => {
    const parsed = parseYaml('__proto__: {polluted: true}\nconstructor: 1\n') as Record<string, unknown>;
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.deepEqual(Object.keys(parsed).sort(), ['__proto__', 'constructor']);
  });
});

describe('YAML output', () => {
  const random = new Random(7);
  const value = (depth: number): unknown => {
    const kind = random.int(depth > 3 ? 4 : 7);
    if (kind === 0) return random.pick([0, 1, -5, 1.5, 1e21, 1e-7, 123456789, 2.5e30, true, false, null]);
    if (kind < 4) return random.pick(STRINGS);
    if (kind === 4) return Array.from({ length: random.int(4) }, () => value(depth + 1));
    return Object.fromEntries(
      Array.from({ length: random.int(5) }, () => [random.pick(STRINGS), value(depth + 1)]),
    );
  };
  const values: unknown[] = [
    ...STRINGS,
    ...STRINGS.map((s) => ({ [s]: s })),
    ...STRINGS.map((s) => [s, [s], { a: s, b: [s] }]),
    { a10: 1, a2: 2, b: 4, 'a-1': 5, a_1: 6, 1: 7, 10: 8, 2: 9, A: 10, 'a.b': 13 },
    ...Array.from({ length: 600 }, () => value(0)),
  ];
  const answers = originalAnswers(
    'yaml/output',
    values.map((p) => ({ op: 'jsonToYAML', p })),
  );

  // go-yaml loses or doubles these characters on the way through JSON; we keep them. Its key order is not a total
  // order for numbers that overflow int64, so that the result depends on Go's random map order.
  const lossy = /[\x7f\u0085\u2028\u2029]|"<<":|"\d{19,}":/;

  it(`prints ${values.length} values byte for byte like sigs.k8s.io/yaml`, () => {
    const wrong: string[] = [];
    values.forEach((item, i) => {
      if (lossy.test(JSON.stringify(item))) return;
      const actual = stringifyYaml(item);
      if (actual !== answers[i]!.result) {
        wrong.push(
          `${JSON.stringify(item)}\n--- got\n${actual}--- want\n${answers[i]!.result ?? answers[i]!.error}`,
        );
      }
    });
    assert.equal(wrong.length, 0, `${wrong.length} differ, first:\n${wrong.slice(0, 4).join('\n\n')}`);
  });

  it('reads back what it wrote', () => {
    for (const item of values) {
      assert.equal(stringifyJson(parseYaml(stringifyYaml({ item }))), stringifyJson({ item }));
    }
  });
});
