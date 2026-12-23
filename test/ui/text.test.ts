import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countChanges, diffLines, markChange, toRows, toSections } from '../../src/ui/lib/diff.ts';
import { tokenize } from '../../src/ui/lib/highlight.ts';
import { comparedManifests, manifestText, readManifest } from '../../src/ui/lib/manifest.ts';

const lines = (count: number, change: (index: number) => string = (index) => `line ${index}`): string =>
  Array.from({ length: count }, (_, index) => change(index)).join('\n');

/** Puts a comparison together again. */
const sideOf = (before: string, after: string, side: 'removed' | 'added'): string =>
  diffLines(before, after)
    .filter(({ type }) => type === 'same' || type === side)
    .map(({ text }) => text)
    .join('\n');

describe('diffLines', () => {
  it('finds the changed line', () => {
    const result = diffLines('a\nb\nc', 'a\nB\nc');
    assert.deepEqual(
      result.map(({ type, text }) => [type, text]),
      [
        ['same', 'a'],
        ['removed', 'b'],
        ['added', 'B'],
        ['same', 'c'],
      ],
    );
    assert.deepEqual(countChanges(result), { added: 1, removed: 1 });
  });

  it('contains both texts, whatever they are', () => {
    let seed = Number(process.env.SEED ?? 7);
    const random = (limit: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    for (let round = 0; round < 300; round++) {
      const text = (): string => lines(random(12) + 1, () => 'abcd'[random(4)] ?? '');
      const before = text();
      const after = text();
      assert.equal(sideOf(before, after, 'removed'), before);
      assert.equal(sideOf(before, after, 'added'), after);
    }
  });

  it('gives up on texts that have nothing in common, but not on the time', () => {
    const start = performance.now();
    const result = diffLines(
      lines(20_000, (index) => `a${index}`),
      lines(20_000, (index) => `b${index}`),
    );
    assert.deepEqual(countChanges(result), { added: 20_000, removed: 20_000 });
    assert.ok(performance.now() - start < 3000);
  });

  it('shows an object that is created or deleted', () => {
    assert.deepEqual(countChanges(diffLines('', 'a\nb')), { added: 2, removed: 0 });
    assert.deepEqual(countChanges(diffLines('a\nb', '')), { added: 0, removed: 2 });
  });
});

describe('the views of a comparison', () => {
  const comparison = diffLines(
    lines(40),
    lines(40, (index) => (index === 20 ? 'changed' : `line ${index}`)),
  );
  it('leaves out what is far from a change', () => {
    const sections = toSections(comparison, 3);
    assert.deepEqual(
      sections.map(({ type, lines: { length } }) => [type, length]),
      [
        ['gap', 17],
        ['lines', 8],
        ['gap', 16],
      ],
    );
  });
  it('puts a changed line next to the old one', () => {
    const changed = toRows(comparison).find(({ left, right }) => left !== right);
    assert.deepEqual([changed?.left?.text, changed?.right?.text], ['line 20', 'changed']);
    assert.equal(toRows(comparison).length, 40);
  });
  it('marks what differs inside of a line', () => {
    assert.deepEqual(markChange('image: web:1.2', 'image: web:1.3'), [
      ['image: web:1.', '2', ''],
      ['image: web:1.', '3', ''],
    ]);
    assert.equal(markChange('abc', 'xyz'), undefined);
  });
});

describe('tokenize', () => {
  const cases: [string, string][] = [
    ['name: web', 'key mark text string'],
    ['  - image: nginx:1.27', 'mark key mark text string'],
    ['replicas: 3', 'key mark text literal'],
    ['  # note', 'comment'],
    ['script: |', 'key mark text mark'],
    ['"a: b": "c"', 'key mark text string'],
    ['- plain text', 'mark string'],
  ];
  for (const [line, types] of cases)
    it(`splits ${line}`, () => {
      const tokens = tokenize(line);
      assert.equal(tokens.map(({ text }) => text).join(''), line);
      assert.equal(tokens.map(({ type }) => type).join(' '), types);
    });
  it('takes linear time for hostile lines', () => {
    const start = performance.now();
    for (const part of ['a:', ' :', '"\\', '- ', 'a: ', "'"])
      for (let length = 0; length < 20; length++) tokenize(part.repeat(990));
    assert.ok(performance.now() - start < 500);
  });
});

describe('manifests', () => {
  const live = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'web', managedFields: [{ manager: 'kubectl' }] },
    data: { count: '3' },
  };
  it('leaves out the managed fields unless they are asked for', () => {
    assert.equal(manifestText(live).includes('managedFields'), false);
    assert.ok(manifestText(live, { hasManagedFields: true }).includes('managedFields'));
    assert.match(manifestText(live), /count: "3"/);
  });
  it('compares the normalized states', () => {
    const states = { normalizedLiveState: JSON.stringify(live), predictedLiveState: 'null' };
    const { before, after } = comparedManifests(states);
    assert.match(before, /kind: ConfigMap/);
    assert.equal(after, '');
  });
  it('reads missing objects', () => {
    for (const text of [undefined, '', 'null', '[]']) assert.equal(readManifest(text), undefined);
  });
  it('keeps numbers that JavaScript would round', () => {
    assert.match(
      manifestText(readManifest('{"metadata":{},"big":12345678901234567890}')),
      /big: 12345678901234567890/,
    );
  });
});
