import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExpiringCache } from '../../src/cloud/cache.ts';
import { ArgoError } from '../../src/errors.ts';

interface Item {
  readonly name: string;
  readonly expiresAt?: number;
}

describe('the cache for tokens', () => {
  const later = (milliseconds: number): number => Date.now() + milliseconds;

  it('keeps what has not expired, for each key', async () => {
    const cache = new ExpiringCache<Item>();
    let count = 0;
    const get = (key: string, expiresAt?: number): Promise<Item> =>
      cache.get(key, 1000, undefined, async () => ({
        name: `${key}${++count}`,
        ...(expiresAt !== undefined && { expiresAt }),
      }));
    const names: string[] = [];
    for (const [key, expiresAt] of [
      ['a', later(60_000)],
      ['a', later(60_000)],
      ['b', later(500)],
      ['b', undefined],
      ['b', undefined],
    ] as const)
      names.push((await get(key, expiresAt)).name);
    assert.deepEqual(names, ['a1', 'a1', 'b2', 'b3', 'b3']);
  });

  it('does not keep errors', async () => {
    const cache = new ExpiringCache<Item>();
    const fail = async (): Promise<Item> => {
      throw new ArgoError('UNAVAILABLE', 'busy');
    };
    await assert.rejects(cache.get('a', 0, undefined, fail), { message: 'busy' });
    assert.equal((await cache.get('a', 0, undefined, async () => ({ name: 'good' }))).name, 'good');
  });

  it('asks again when the caller that asked first has given up', async () => {
    const cache = new ExpiringCache<Item>();
    const controller = new AbortController();
    const first = cache.get(
      'a',
      0,
      controller.signal,
      () =>
        new Promise((_, reject) =>
          controller.signal.addEventListener('abort', () => reject(new ArgoError('ABORTED', 'x'))),
        ),
    );
    const second = cache.get('a', 0, undefined, async () => ({ name: 'second' }));
    controller.abort();
    await assert.rejects(first, { code: 'ABORTED' });
    assert.equal((await second).name, 'second');
  });
});
