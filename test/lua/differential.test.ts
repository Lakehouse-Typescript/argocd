/** Compares the interpreter and the Argo CD functions with recorded answers of gopher-lua and Argo CD. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARGO_CALLS } from './argo-calls.ts';
import {
  type Outcome,
  performCall,
  readFixture,
  readPrograms,
  runProgram,
  withoutAddresses,
} from './support.ts';

// The recorded results of os.date and os.time are for this zone.
process.env.TZ = 'UTC';

const recorded = readFixture('programs.json.gz') as Record<string, Record<string, Outcome>>;

for (const [file, programs] of readPrograms()) {
  describe(file, () => {
    for (const program of programs) {
      it(program.name, () => {
        const expected = recorded[file]?.[program.name];
        assert.ok(expected, 'not recorded yet; see test/fixtures/lua/README.md');
        assert.deepEqual(withoutAddresses(runProgram(program)), withoutAddresses(expected));
      });
    }
  });
}

it('random programs', () => {
  for (const [script, expected] of readFixture('random.json.gz') as [string, Outcome][]) {
    const actual = runProgram({ name: '', script, openLibs: true });
    assert.deepEqual(withoutAddresses(actual), withoutAddresses(expected), script);
  }
});

describe('Argo CD functions', () => {
  const answers = readFixture('calls.json.gz') as Record<string, Outcome>;
  for (const call of ARGO_CALLS) {
    it(call.name, () => {
      const expected = answers[call.name];
      assert.ok(expected, 'not recorded yet; see test/fixtures/lua/README.md');
      assert.deepEqual(withoutAddresses(performCall(call)), withoutAddresses(expected));
    });
  }
});
