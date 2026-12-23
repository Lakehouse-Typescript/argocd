import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { errorMessage } from '../../src/errors.ts';
import { parseJson } from '../../src/json/index.ts';
import { decode, encode, toJson } from '../../src/rpc/codec.ts';
import { fromJson } from '../../src/rpc/json-reader.ts';
import { type MessageType, messageIds, messageType } from '../../src/rpc/schema.ts';
import { WireWriter } from '../../src/rpc/wire.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { damageBytes, damageJson } from './mutations.ts';

const ORACLE = '/opt/oracle/bin/oracle-rpc';

/** One random message of the original for every type. `again` is `=` or what it writes after a round trip as JSON. */
interface Sample {
  wire: string;
  json: string;
  again?: string;
}

/** These two are only parts of other messages, which write them in a special way. */
const PARTS = ['v1alpha1.ResourceOverride', 'v1alpha1.ApplicationSourcePluginParameter'];

const types = messageIds()
  .filter((id) => !PARTS.includes(id))
  .map(messageType);

/** Messages of this kind have several forms of which one is set. The original never writes them as JSON. */
const hasVariants = ({ fields }: MessageType): boolean => fields.some(({ isOneof }) => isOneof);

const samples = originalAnswers(
  'rpc/codec',
  types.map(({ id }) => ({ op: 'random', p: { type: id, seed: SEED } })),
  ORACLE,
).map(({ result }) => result as Sample | undefined);

test('random messages of every type', () => {
  let count = 0;
  for (const [i, type] of types.entries()) {
    const sample = samples[i];
    if (sample === undefined) continue;
    const wire = Buffer.from(sample.wire, 'base64');
    const message = decode(type, wire);
    assert.deepEqual(decode(type, encode(type, message)), message, type.id);
    // Some types cannot be written as JSON.
    if (!sample.json || hasVariants(type)) continue;
    assert.equal(toJson(type, message), sample.json, type.id);
    assert.equal(toJson(type, Object(parseJson(sample.json))), sample.json, type.id);
    // Go cannot read everything back that it writes.
    const again = sample.again === '=' ? sample.wire : sample.again;
    if (again) assert.equal(encode(type, fromJson(type, sample.json)).toString('base64'), again, type.id);
    count++;
  }
  assert.ok(count > 300, `${count} types`);
});

/** What a function returns, or the message of its error. */
function outcome(work: () => string): string {
  try {
    return work();
  } catch (error) {
    return `error: ${errorMessage(error)}`;
  }
}

const outcomeOf = ({ result, error }: OracleAnswer): string =>
  error === undefined ? String(result) : `error: ${error}`;

test('damaged messages', () => {
  const random = new Random(SEED);
  const cases = types.flatMap((type, i) => {
    if (hasVariants(type)) return [];
    const wire = damageBytes(random, Buffer.from(samples[i]?.wire ?? '', 'base64'));
    return [{ type, wire }];
  });
  const answers = originalAnswers(
    'rpc/codec-damaged',
    cases.map(({ type, wire }) => ({ op: 'decode', p: { type: type.id, data: wire.toString('base64') } })),
    ORACLE,
  );
  // Errors about wrong types name the field in Go.
  const comparable = (text: string): string => text.replace(/^(error: .*)field \w+/, '$1').toLowerCase();
  let errors = 0;
  for (const [i, { type, wire }] of cases.entries()) {
    const actual = outcome(() => toJson(type, decode(type, wire)));
    const expected = outcomeOf(answers[i] ?? {});
    if (expected.startsWith('error')) errors++;
    // We read JSON inside of messages at once, the original only when somebody needs it. It also writes times after
    // the year 9999, and knows when a number stands for no type.
    if (
      /^error: (invalid JSON|.*parsing time "-?\d{5})/.test(actual) ||
      expected.includes('impossible IntOrString')
    )
      continue;
    // Types of Kubernetes have their own messages.
    if (/negative length|(RawExtension|JSON|FieldsV1): (ill|wire)/.test(expected))
      assert.match(actual, /^error/);
    // The original sorts names that are not UTF-8 by their bytes, we by the replacement characters.
    else if (expected.includes('\ufffd') && !expected.startsWith('error'))
      assert.deepEqual(parseJson(actual), parseJson(expected), `${type.id} ${wire.toString('base64')}`);
    else assert.equal(comparable(actual), comparable(expected), `${type.id} ${wire.toString('base64')}`);
  }
  assert.ok(errors > 100 && errors < cases.length - 50, `${errors} of ${cases.length} are errors`);
});

test('damaged JSON', () => {
  const random = new Random(SEED);
  // The settings hold types that nobody sends to the server. We are not as lenient there with the names in JSON.
  const cases = types.flatMap((type, i) =>
    type.id === 'settings.Settings' ? [] : [{ type, json: damageJson(random, samples[i]?.json || '{}') }],
  );
  const answers = originalAnswers(
    'rpc/codec-json',
    cases.map(({ type, json }) => ({ op: 'encode', p: { type: type.id, data: json } })),
    ORACLE,
  );
  for (const [i, { type, json }] of cases.entries()) {
    const actual = outcome(() => encode(type, fromJson(type, json)).toString('base64'));
    const expected = outcomeOf(answers[i] ?? {});
    // The original quotes less of a wrong escape when its buffer ends there.
    const withoutEscape = (text: string): string =>
      text.replace(/^(error: invalid escape sequence ).*/s, '$1');
    if (withoutEscape(actual) === withoutEscape(expected) || expected === 'error: EOF') continue;
    // JSON inside of JSON keeps its form in the original, e.g. names that are there twice.
    assert.doesNotMatch(actual + expected, /^error|error: /, `${type.id} ${json}`);
    const read = (wire: string): string => toJson(type, decode(type, Buffer.from(wire, 'base64')));
    assert.deepEqual(parseJson(read(actual)), parseJson(read(expected)), `${type.id} ${json}`);
  }
});

test('names from a client never reach a prototype', () => {
  const application = messageType('v1alpha1.Application');
  const json = '{"__proto__":{"x":1},"metadata":{"labels":{"__proto__":"a","constructor":"b"}}}';
  const message = decode(application, encode(application, fromJson(application, json)));
  assert.equal(Object.getPrototypeOf(message), Object.prototype);
  const { labels } = message.metadata as { labels: object };
  assert.equal(Object.getPrototypeOf(labels), Object.prototype);
  assert.deepEqual(Object.entries(labels), Object.entries({ ['__proto__']: 'a', constructor: 'b' }));
  assert.equal(Reflect.get({}, 'x'), undefined);
  assert.match(toJson(application, message), /"labels":\{"__proto__":"a","constructor":"b"\}/);
});

test('messages that are made to do harm', () => {
  // No type contains itself, so only JSON and groups, which nobody uses, can be nested without end.
  const generator = messageType('v1alpha1.ListGenerator');
  const nested = '['.repeat(100_000) + ']'.repeat(100_000);
  const writer = new WireWriter();
  writer.messageField(1, () => writer.messageField(1, () => writer.textField(1, nested)));
  const wire = writer.finish();
  assert.throws(() => decode(generator, wire), { code: 'INVALID_ARGUMENT', message: /nested|depth/ });
  assert.throws(() => fromJson(generator, `{"elements":[${nested}]}`), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => decode(generator, Buffer.alloc(100_000, 0x0b)), { code: 'INVALID_ARGUMENT' });

  // Lengths far beyond the end must not reserve memory, and each byte may only be read once.
  const list = messageType('v1alpha1.ApplicationList');
  const before = process.memoryUsage().arrayBuffers;
  for (const length of ['ffffffff07', 'ffffffffffffffff7f', '80808010'])
    assert.throws(() => decode(list, Buffer.from(`12${length}00`, 'hex')), { code: 'INVALID_ARGUMENT' });
  assert.ok(process.memoryUsage().arrayBuffers - before < 10_000_000);
  const start = performance.now();
  const many = decode(list, Buffer.from('1200'.repeat(200_000), 'hex'));
  assert.equal((many.items as unknown[]).length, 200_000);
  assert.throws(() => fromJson(list, '['.repeat(1_000_000)), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => fromJson(list, `{"items":[${'{},'.repeat(200_000)}`), { code: 'INVALID_ARGUMENT' });
  assert.ok(performance.now() - start < 5000);
});
