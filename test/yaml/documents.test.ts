import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { parseYamlDocuments, splitYaml } from '../../src/yaml/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { isWellFormed, randomStream } from './generate.ts';
import { answersTo, assertLikeOriginal, outcomeOf } from './support.ts';

const TEXTS = [
  'a: 1\n---\n---\n# x\n---\nb: "---"\nc: |\n  ---\n',
  'a: 1\n---\nb: 2',
  '---\na: 1\n---',
  '---\n---\n---\na: 1\n',
  'a: 1\n--- # comment\nb: 2\n',
  'a: 1\n---   \nb: 2\n',
  'a: 1\n--- b\n',
  'a: [\n---b\n',
  'a: 1\n----\nb: 2\n',
  'a: 1\r\n---\r\nb: 2\r\n',
  'a: 1\n ---\nb: 2\n',
  'a: "x\n---\ny"\n',
  'a: 1\n...\n---\nb: 2\n',
  'a: 1\n---\nb: [\n---\nc: {\n',
  'a: 1\n---\nb: c: d\n',
  '---\nb: c: d\n',
  '---\n---\nb: c: d\n',
  '~\n---\nnull\n---\n5\n---\nx\n',
  '',
  '\n',
  '---',
  '{"a":1}',
  '{"a":1}\n{"b":"}"}',
  '{"a":1}{"b":2}[3] "x" 4 null true',
  '{"b" : 1.50, "a":"\\u003c"}',
  '{"a":1}\n---\na: 2\n---\n{"b":1}\n',
  '{"a":1}{"b":1}\n---\na: 2\n',
  '{"a":1} x\n',
  '{"a":1}\n\n  \nb: 1\n',
  '{"a":1}  b: 1\n',
  '{"a":1}\n[\n',
  '{"a":1}\nx',
  '{"a":1}\n   ',
  "{'a': 1}\n---\nb: 2\n",
  '{a: 1}\n---\nb: [\n',
  '{a: 1\n---\nb: 2\n',
  '{{ .Values.x }}\n',
  '{"a":1,}',
  '{"a"',
  '{"a":"\\x"}',
  '{"a":"\\u12"}',
  '{"é" 1}',
  '{"a":nulx',
  '{"a":1}{"b":2} 01',
  '{"a":1}{"b":2} -',
  '{"a":1}{"b":2} 1.x',
  '{"a":1}{"b":2} "\\é"',
  '{"a":1}{"b":2} "\x01"',
  '{"a":1}{"b":2} [1 2]',
  '{"a":1}{"b":2} {"a":1 2}',
  '{"a":1}{"b":2} {"a" 2}',
  '\u2003\n{"a":1}{"b":2}',
  '\ufeff{"a":1}{"b":2}',
  `${' '.repeat(4095)}{"a":1}{"b":2}`,
  `${' '.repeat(4096)}{"a":1}{"b":2}`,
  // The JSON of these texts is not the same any more after it was read as YAML.
  'a: "\\x7f"\n',
  'a: "x \\N y"\n',
  'a: "\\uFFFE"\n',
  'a: -0.0\nb: !!binary wqA=\n',
  `? ${'<'.repeat(200)}\n: 1\n`,
  `? ${'x'.repeat(1025)}\n: 1\n`,
  '{"a":"\\ud83d\\ude00"}',
  '{"a":"\\/"}',
  '{"a":-0}',
];

const random = new Random(SEED);
const STREAMS = Array.from({ length: 4000 }, () => randomStream(random)).filter(isWellFormed);

// The JSON decoder of Go shows only the part of a wrong text that is in its buffer.
const isCutText = (actual: string, expected: string): boolean => {
  const pattern =
    /^(error: .*?)(?:json: offset \d+: )?(invalid (?:escape sequence|character)) .* (in string|looking for .*)$/s;
  const [ours, theirs] = [pattern.exec(actual), pattern.exec(expected)];
  return ours !== null && theirs !== null && ours.slice(1).join() === theirs.slice(1).join();
};

for (const [name, texts] of Object.entries({ streams: TEXTS, 'random-streams': STREAMS })) {
  describe(name, () => {
    const answers = answersTo('splitYAML', texts, `yaml/${name}`);

    it(`splits ${texts.length} streams like SplitYAML`, () => {
      assertLikeOriginal(answers, 'splitYAML', texts, splitYaml, name === 'streams' ? undefined : isCutText);
    });

    it('parses the documents like SplitYAML', () => {
      // SplitYAML reads the JSON text of each document as YAML.
      const parts = answers.flatMap(({ result }) => (result ?? []) as string[]);
      const values = answersTo('yamlToJSON', parts, `yaml/${name}-values`);
      let next = 0;
      texts.forEach((text, i) => {
        const { result, error } = answers[i] ?? {};
        const own = values.slice(next, (next += ((result ?? []) as string[]).length));
        const failure = error ?? own.find((value) => value.error !== undefined)?.error;
        const actual = outcomeOf(() => parseYamlDocuments(text));
        if (failure === undefined) {
          const expected = own.map((value) => parseJson(value.result as string));
          assert.equal(actual, stringifyJson(expected), JSON.stringify(text));
        } else {
          assert.match(actual, /^error: failed to unmarshal manifest: /, JSON.stringify(text));
          if (name === 'streams') assert.ok(actual.endsWith(failure), `${actual}\n${failure}`);
        }
      });
    });
  });
}
