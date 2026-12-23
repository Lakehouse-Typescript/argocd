/** The benchmarks of go-jsonnet and jsonnet. The fixture has the time the Go program took for each of them. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { evaluateJsonnet, JsonnetError } from '../../src/jsonnet/index.ts';
import { loadFixture } from './upstream-suites.ts';

interface Benchmark {
  readonly name: string;
  readonly source: string;
  readonly fails: boolean;
  /** SHA-256 of the output, or the text of the error. */
  readonly expected: string;
  readonly milliseconds: number;
}

/** Usually it is less than half of the time. The rest is for slow and busy machines. */
const MAX_FACTOR = 6;
const EXTRA_MILLISECONDS = 1500;

for (const { name, source, fails, expected, milliseconds } of loadFixture<Benchmark[]>(
  'benchmarks.json.gz',
)) {
  test(`benchmark ${name}`, () => {
    const start = performance.now();
    let result: string;
    try {
      result = createHash('sha256')
        .update(evaluateJsonnet(name.split('/')[1]!, source))
        .digest('hex');
    } catch (error) {
      assert.ok(fails && error instanceof JsonnetError, String(error));
      result = error.format({ maxTrace: 0 });
    }
    const elapsed = performance.now() - start;
    assert.equal(result, expected);
    const limit = milliseconds * MAX_FACTOR + EXTRA_MILLISECONDS;
    assert.ok(elapsed < limit, `took ${elapsed} ms, go-jsonnet needs ${milliseconds} ms`);
  });
}
