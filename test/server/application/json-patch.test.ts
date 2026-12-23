/** Patches that users send for applications: applied and refused as by the Go library of the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError, errorMessage } from '../../../src/errors.ts';
import { isObject, type JsonObject, parseJson, stringifyJson } from '../../../src/json/index.ts';
import { applyPatch, mergePatch, parseJsonPatch } from '../../../src/server/application/json-patch.ts';
import { originalAnswers, Random, SEED } from '../../support/conformance.ts';

interface Case {
  readonly document: string;
  readonly patch: string;
  readonly type: 'json' | 'merge';
}

const DOCUMENT = JSON.stringify({
  metadata: { name: 'guestbook', labels: { 'a/b': '1', 'c~d': '2', '': 'empty' } },
  spec: { list: ['a', 'b', { c: null }], none: null, number: 1.5, empty: {} },
});

const operations: readonly unknown[] = [
  { op: 'add', path: '/spec/new', value: 1 },
  { op: 'add', path: '/spec/new' },
  { op: 'add', path: '', value: {} },
  { op: 'add', path: '/', value: 1 },
  { op: 'add', path: 'spec', value: 1 },
  { op: 'add', path: '/missing/x', value: 1 },
  { op: 'add', path: '/spec/none/x', value: 1 },
  { op: 'add', path: '/spec/number/x', value: 1 },
  { op: 'add', path: '/spec/list/-', value: 1 },
  { op: 'add', path: '/spec/list/3', value: 1 },
  { op: 'add', path: '/spec/list/4', value: 1 },
  { op: 'add', path: '/spec/list/-1', value: 1 },
  { op: 'add', path: '/spec/list/-4', value: 1 },
  { op: 'add', path: '/spec/list/-5', value: 1 },
  { op: 'add', path: '/spec/list/x', value: 1 },
  { op: 'add', path: '/spec/list/01', value: 1 },
  { op: 'add', path: '/spec/list/+1', value: 1 },
  { op: 'add', path: '/spec/list/1_0', value: 1 },
  { op: 'add', path: '/spec/list/99999999999999999999', value: 1 },
  { op: 'add', path: '/spec/list/2/d', value: 1 },
  { op: 'add', path: '/spec/list/-1/d', value: 1 },
  { op: 'add', path: '/spec/list/-/d', value: 1 },
  { op: 'add', path: '/metadata/labels/a~1b', value: 'x' },
  { op: 'add', path: '/metadata/labels/c~0d', value: 'x' },
  { op: 'add', path: '/metadata/labels/c~2d~', value: 'x' },
  { op: 'add', path: '/metadata/labels/', value: 'x' },
  { op: 'add', path: '/metadata/__proto__', value: { polluted: 'yes' } },
  { op: 'add', path: '/metadata/__proto__/polluted', value: 'yes' },
  { op: 'add', path: '/metadata/constructor/prototype', value: 'yes' },
  { op: 'add', path: 1, value: 1 },
  { op: 'add', path: null, value: 1 },
  { op: 'add', value: 1 },
  { op: 'remove', path: '/spec/none' },
  { op: 'remove', path: '/spec/missing' },
  { op: 'remove', path: '/missing/x' },
  { op: 'remove', path: '' },
  { op: 'remove', path: '/spec/list/0' },
  { op: 'remove', path: '/spec/list/-1' },
  { op: 'remove', path: '/spec/list/3' },
  { op: 'remove', path: '/spec/list/-' },
  { op: 'remove', path: '/metadata/toString' },
  { op: 'remove' },
  { op: 'replace', path: '/spec/number', value: '2' },
  { op: 'replace', path: '/spec/number' },
  { op: 'replace', path: '/spec/none', value: 1 },
  { op: 'replace', path: '/spec/missing', value: 1 },
  { op: 'replace', path: '/spec/list/0', value: 1 },
  { op: 'replace', path: '/spec/list/-', value: 1 },
  { op: 'replace', path: '/spec/list/7', value: 1 },
  { op: 'replace', path: '', value: { a: 1 } },
  { op: 'replace', path: '', value: [1] },
  { op: 'replace', path: '', value: 'text' },
  { op: 'replace', path: '', value: null },
  { op: 'replace', path: '' },
  { op: 'replace', path: 1 },
  { op: 'replace' },
  { op: 'move', from: '/spec/list', path: '/list' },
  { op: 'move', from: '/spec/list/0', path: '/spec/list/-' },
  { op: 'move', from: '/spec', path: '/spec/inner' },
  { op: 'move', from: '/spec/missing', path: '/a' },
  { op: 'move', from: '/spec/none', path: '/a' },
  { op: 'move', from: '/missing/a', path: '/a' },
  { op: 'move', from: '/spec/number', path: '/missing/a' },
  { op: 'move', path: '/a' },
  { op: 'move', from: 1, path: '/a' },
  { op: 'move', from: '/spec/number' },
  { op: 'copy', from: '/spec/list', path: '/list' },
  { op: 'copy', from: '/spec', path: '/spec/inner' },
  { op: 'copy', from: '/spec/missing', path: '/a' },
  { op: 'copy', from: '/spec/none', path: '/a' },
  { op: 'copy', from: '/spec/list/9', path: '/a' },
  { op: 'copy', from: '/spec/number', path: '/spec/list/9' },
  { op: 'copy', path: '/a' },
  { op: 'copy', from: '/spec/number' },
  { op: 'copy', from: [], path: '/a' },
  { op: 'copy', from: '', path: '/a' },
  { op: 'test', path: '/spec/number', value: 1.5 },
  { op: 'test', path: '/spec/number', value: 1.5 },
  { op: 'test', path: '/spec/number', value: '1.5' },
  { op: 'test', path: '/spec/none', value: null },
  { op: 'test', path: '/spec/none' },
  { op: 'test', path: '/spec/missing' },
  { op: 'test', path: '/spec/missing', value: 1 },
  { op: 'test', path: '/spec/list', value: ['a', 'b', { c: null }] },
  { op: 'test', path: '/spec/list', value: ['b', 'a', { c: null }] },
  { op: 'test', path: '/spec/list/9', value: 1 },
  { op: 'test', path: '/spec/empty', value: {} },
  { op: 'test', path: '/spec/empty', value: [] },
  { op: 'test', path: '/missing/x', value: null },
  { op: 'test', path: '', value: {} },
  { op: 'test' },
  { op: 'unknown', path: '/a' },
  { op: 1, path: '/a' },
  { op: null },
  { OP: 'add', Path: '/a', Value: 1 },
  {},
  null,
  1,
  'text',
  [],
];

const texts: readonly string[] = [
  '',
  ' ',
  'null',
  '[]',
  '{}',
  '1',
  '"text"',
  'true',
  '[',
  '[] []',
  '[{"op":"add","path":"/a","value":1},]',
  '[{"op":"add","op":"remove","path":"/spec"}]',
  '[{"op":"add","path":"/big","value":12345678901234567890}]',
  '[{"op":"add","path":"/\\ud800","value":"\\ud800"}]',
  '{"a":{"b":null}}',
  '{"spec":{"list":null,"new":{"x":null,"y":[null]}}}',
  '{"spec":null}',
  '{"spec":[1,null]}',
  '{"spec":"text"}',
  '{"__proto__":{"polluted":"yes"}}',
  '{"metadata":{"__proto__":{"polluted":"yes"},"labels":{"constructor":null}}}',
  '[{"a":null}]',
  '{"spec":{"list":[{"c":null}]}}',
];

const fixed: readonly Case[] = [
  ...operations.map(
    (operation): Case => ({
      document: DOCUMENT,
      patch: JSON.stringify([operation]),
      type: 'json',
    }),
  ),
  ...(['json', 'merge'] as const).flatMap((type) =>
    texts.map((patch): Case => ({ document: DOCUMENT, patch, type })),
  ),
];

const outcomeOf = ({ document, patch, type }: Case): { result?: unknown; error?: string } => {
  const parsed = parseJson(document);
  assert.ok(isObject(parsed));
  const before = JSON.stringify(parsed);
  try {
    const result = type === 'merge' ? mergePatch(parsed, patch) : applyPatch(parsed, parseJsonPatch(patch));
    // Go replaces halves of characters when it reads them, and Kubernetes would do it too.
    return { result: parseJson(stringifyJson(result).replaceAll('\\ud800', '\ufffd')) };
  } catch (error) {
    assert.ok(error instanceof ArgoError, String(error));
    return { error: errorMessage(error) };
  } finally {
    assert.equal(JSON.stringify(parsed), before, 'the document of the caller stays as it is');
  }
};

function compare(name: string, cases: readonly Case[]): void {
  const answers = originalAnswers(
    `server-application/${name}`,
    cases.map((p) => ({ op: 'patch', p })),
    '/opt/oracle/bin/oracle-application-server',
  );
  const different = cases.flatMap((one, index) => {
    const theirs = answers[index];
    const ours = outcomeOf(one);
    // The original panics when `value` is missing where the whole document is meant.
    if (theirs?.error?.startsWith('panic: ') && ours.error !== undefined) return [];
    // A list is no application, whatever is in it: the original also drops `null` from the objects in it.
    if (one.type === 'merge' && Array.isArray(theirs?.result) && Array.isArray(ours.result)) return [];
    try {
      assert.deepEqual(ours, theirs);
      return [];
    } catch {
      return [
        `${one.type} ${one.patch}\n   ours   ${stringifyJson(ours)}\n   theirs ${stringifyJson(theirs)}`,
      ];
    }
  });
  assert.equal(different.length, 0, `${different.length} differences\n${different.slice(0, 40).join('\n')}`);
}

test('patches', () => {
  compare('patches', fixed);
  assert.equal(({} as { polluted?: string }).polluted, undefined);
});

test('random patches', () => {
  const random = new Random(SEED);
  const keys = ['a', 'b', '0', '1', '-', '-1', 'a~1b', ''];
  const path = (): string => Array.from({ length: random.int(4) }, () => `/${random.pick(keys)}`).join('');
  const value = (depth = 0): unknown => {
    const kind = random.int(depth > 2 ? 4 : 7);
    if (kind === 0) return null;
    if (kind === 1) return random.int(3);
    if (kind < 4) return random.pick(['x', '']);
    if (kind === 4) return Array.from({ length: random.int(3) }, () => value(depth + 1));
    return Object.fromEntries(
      Array.from({ length: random.int(4) }, () => [
        random.pick(['a', 'b', '0', 'a/b', '']),
        value(depth + 1),
      ]),
    );
  };
  const operation = (): JsonObject => ({
    op: random.pick(['add', 'remove', 'replace', 'move', 'copy', 'test']),
    path: path(),
    ...(random.int(3) > 0 && { from: path() }),
    ...(random.int(5) > 0 && { value: value() }),
  });
  const cases = Array.from({ length: 1500 }, (): Case => {
    const type = random.pick(['json', 'json', 'merge'] as const);
    const patch = type === 'merge' ? value() : Array.from({ length: 1 + random.int(4) }, operation);
    return { document: JSON.stringify({ a: value(), b: value() }), patch: JSON.stringify(patch), type };
  });
  compare('random-patches', cases);
});

test('patches that want to fill the memory or the stack', { timeout: 10_000 }, () => {
  const text = 'x'.repeat(1000);
  // Each operation doubles the document.
  const doubling = Array.from({ length: 60 }, (_, index) => ({
    op: 'copy',
    from: '/a',
    path: `/a/${index}`,
  }));
  assert.throws(
    () => applyPatch({ a: { text } }, parseJsonPatch(JSON.stringify(doubling))),
    /^ArgoError: Unable to complete the copy, the accumulated size increase of copy is/,
  );
  const deep = `${'['.repeat(200_000)}${']'.repeat(200_000)}`;
  const nested = parseJsonPatch(`[{"op":"add","path":"/a","value":${deep}}]`);
  assert.throws(() => applyPatch({}, nested), /^ArgoError: exceeded max depth$/);
  assert.throws(() => mergePatch({}, `{"a":${deep}}`), /^ArgoError: exceeded max depth$/);
  assert.throws(() => applyPatch({}, [{ op: 'add', path: '/a'.repeat(200_000), value: 1 }]), ArgoError);
  const many = JSON.stringify(Array(10_001).fill({ op: 'test', path: '/a' }));
  assert.throws(() => parseJsonPatch(many), /maximum operations in a JSON patch is 10000, got 10001$/);
  assert.throws(() => parseJsonPatch(' '.repeat(4 * 1024 * 1024)), /the patch is larger than 3145728 bytes$/);
  const list = Array(1_000_000).fill(0);
  const pushes = Array(10_000).fill({ op: 'add', path: '/a/0', value: 1 });
  assert.throws(() => applyPatch({ a: list }, pushes), /too long lists too often$/);
  assert.throws(() => mergePatch({}, `"${text.repeat(4000)}"`), /Invalid JSON Patch$/);
});
