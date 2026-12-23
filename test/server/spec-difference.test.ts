import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JsonObject } from '../../src/json/index.ts';
import { messageType, type TypeRef } from '../../src/rpc/schema.ts';
import { specIsDifferent } from '../../src/server/spec-difference.ts';
import { Random, SEED } from '../support/conformance.ts';
import { serverAnswers } from './oracle.ts';

const TYPES = ['v1alpha1.Repository', 'v1alpha1.RepoCreds', 'v1alpha1.Cluster', 'v1alpha1.AppProjectSpec'];
const TIMES = ['2026-01-02T03:04:05Z', '2026-01-02T03:04:06Z'];

function randomValue(random: Random, type: TypeRef): unknown {
  switch (type.kind) {
    case 'message':
      return randomObject(random, type.message?.id ?? '');
    case 'list':
      return Array.from({ length: random.int(4) }, () => type.item && randomValue(random, type.item));
    case 'map':
      return Object.fromEntries(
        ['x', 'y'].filter(() => random.chance(0.5)).map((key) => [key, random.pick(['1', '2'])]),
      );
    case 'bytes':
      return Buffer.from(random.pick(['', 'a', 'ab', 'aab', 'cb'])).toString('base64');
    case 'time':
      return random.pick(TIMES);
    case 'bool':
      return random.chance(0.5);
    case 'string':
      return random.pick(['', 'a', 'b', 'c']);
    default:
      return random.int(3);
  }
}

function randomObject(random: Random, type: string): JsonObject {
  const fields = messageType(type).fields.filter(({ name }) => name !== '' && random.chance(0.3));
  return Object.fromEntries(fields.map((field) => [field.name, randomValue(random, field.type)]));
}

/** Maps have no order in Go, so the keys can come in any order. */
const sorted = (message: string): string => message.split(/[",]/).sort().join();

test('names the differences like the original', () => {
  const random = new Random(SEED);
  const calls = Array.from({ length: 400 }, (_, i) => {
    const type = TYPES[i % TYPES.length]!;
    const a = randomObject(random, type);
    const b = random.chance(0.5) ? { ...a, ...randomObject(random, type) } : randomObject(random, type);
    return { op: 'specDifference', p: { entity: 'thing', type, a, b } };
  });
  const answers = serverAnswers('spec-difference', calls);
  for (const [i, { p }] of calls.entries()) {
    const { message } = specIsDifferent(p.entity, p.type, p.a, p.b);
    assert.equal(sorted(message), sorted(String(answers[i]?.result)), JSON.stringify(p));
  }
});
