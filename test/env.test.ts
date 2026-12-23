import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Environment, EnvironmentReader } from '../src/env.ts';
import { createLogger } from '../src/log.ts';

/** A reader, and what it writes to the log. */
function readerOf(env: Environment): { read: EnvironmentReader; warnings: string[] } {
  const warnings: string[] = [];
  const write = (line: string): void => void warnings.push(JSON.parse(line).msg);
  return { read: new EnvironmentReader(env, createLogger({ format: 'json', write })), warnings };
}

describe('settings from environment variables', () => {
  it('takes the fallback for variables that are missing or empty', () => {
    const { read, warnings } = readerOf({ EMPTY: '' });
    for (const name of ['EMPTY', 'MISSING']) {
      assert.equal(read.text(name, 'x'), 'x');
      assert.deepEqual(read.list(name, ['x']), ['x']);
      assert.deepEqual(read.pairs(name), new Map());
      assert.equal(read.boolean(name, true), true);
      assert.equal(read.integer(name, 3), 3);
      assert.equal(read.number(name, 0.5), 0.5);
      assert.equal(read.duration(name, 1000), 1000);
    }
    assert.deepEqual(warnings, []);
  });

  it('reads lists', () => {
    const { read } = readerOf({ LIST: 'a, b ,c', PATHS: 'x,y;z' });
    assert.deepEqual(read.list('LIST'), ['a', 'b', 'c']);
    assert.deepEqual(read.list('PATHS', [], ';'), ['x,y', 'z']);
  });

  it('reads pairs, and does not log values of wrong ones', () => {
    const { read, warnings } = readerOf({
      GOOD: ' a=1, b = c==,d=',
      BAD: 'a=1,secret',
      TWICE: 'a=secret,a=2',
    });
    assert.deepEqual([...read.pairs('GOOD')], [['a', '1'], ['b', 'c=='], ['d', '']]); // biome-ignore format: pairs
    assert.equal(read.pairs('BAD').size, 0);
    assert.equal(read.pairs('TWICE').size, 0);
    assert.deepEqual(warnings, [
      "Invalid key-value pair when parsing environment 'BAD' as a string map",
      "Duplicate key 'a' when parsing environment 'TWICE' as a string map",
    ]);
  });

  it('reads truth values in any case', () => {
    const { read, warnings } = readerOf({ YES: 'TRUE', NO: 'False', BAD: '1' });
    assert.equal(read.boolean('YES', false), true);
    assert.equal(read.boolean('NO', true), false);
    assert.equal(read.boolean('BAD', true), true);
    assert.deepEqual(warnings, ["Could not parse '1' as a boolean from environment BAD"]);
  });

  it('reads numbers within their limits', () => {
    const { read, warnings } = readerOf({
      N: '+7',
      LOW: '-1',
      HIGH: '11',
      BAD: '1.5',
      HEX: '0x10',
      BLANK: ' ',
    });
    assert.equal(read.integer('N', 3), 7);
    assert.equal(read.integer('LOW', 3), 3);
    assert.equal(read.integer('LOW', 3, -5), -1);
    assert.equal(read.integer('HIGH', 3, 0, 10), 3);
    assert.equal(read.integer('BAD', 3), 3);
    assert.equal(read.number('BAD', 3), 1.5);
    assert.equal(read.integer('HEX', 3), 3);
    assert.equal(read.number('BLANK', 3), 3);
    assert.deepEqual(warnings, [
      'Value in LOW is -1, which is less than minimum 0 allowed',
      'Value in HIGH is 11, which is greater than maximum 10 allowed',
      "Could not parse '1.5' as a number from environment BAD",
      "Could not parse '0x10' as a number from environment HEX",
      "Could not parse ' ' as a number from environment BLANK",
    ]);
  });

  it('reads durations of Go and numbers of days', () => {
    const { read, warnings } = readerOf({ GO: '1h30m', DAYS: '7d', BAD: '5', LONG: '3h' });
    assert.equal(read.duration('GO', 0), 5_400_000);
    assert.equal(read.duration('DAYS', 0), 7 * 86_400_000);
    assert.equal(read.duration('BAD', 1000), 1000);
    assert.equal(read.duration('LONG', 1000, 0, 7_200_000), 1000);
    assert.deepEqual(warnings, [
      "Could not parse '5' as a duration from environment BAD",
      'Value in LONG is 3h0m0s, which is greater than maximum 2h0m0s allowed',
    ]);
  });
});
