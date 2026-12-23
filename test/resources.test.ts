import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Resources } from '../src/resources.ts';

const item = (closed: string[], name: string, error?: Error): AsyncDisposable => ({
  [Symbol.asyncDispose]: async () => {
    closed.push(name);
    if (error) throw error;
  },
});

test('closes the last one first, and all of them after an error', async () => {
  const closed: string[] = [];
  const resources = new Resources();
  resources.use(item(closed, 'a'));
  resources.use(item(closed, 'b', new Error('first')));
  resources.use({ [Symbol.dispose]: () => closed.push('c') });
  resources.use(item(closed, 'd', new Error('second')));
  await assert.rejects(resources[Symbol.asyncDispose](), /second/);
  assert.deepEqual(closed, ['d', 'c', 'b', 'a']);
  await resources[Symbol.asyncDispose]();
  assert.equal(closed.length, 4);
});

test('closes at once what comes after the end', async () => {
  const closed: string[] = [];
  const resources = new Resources();
  await resources[Symbol.asyncDispose]();
  assert.throws(() => resources.use(item(closed, 'late', new Error('ignored'))), { code: 'ABORTED' });
  await resources[Symbol.asyncDispose]();
  assert.deepEqual(closed, ['late']);
});
