import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { it, type TestContext } from 'node:test';
import { createLogger } from '../../src/log.ts';
import { DexProcess } from '../../src/programs/dex-process.ts';
import { until } from '../cache/support.ts';
import { temporaryDirectory } from './support.ts';

/** Runs a shell script in the place of Dex. Every start adds a line with the process id to a file. */
function start(t: TestContext, script: string) {
  const directory = temporaryDirectory(t);
  const file = join(directory, 'dex');
  const starts = join(directory, 'starts');
  writeFileSync(file, `#!/bin/sh\necho $$ >> ${starts}\n${script}\n`);
  chmodSync(file, 0o700);
  const log: string[] = [];
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk;
      callback();
    },
  });
  const dex = new DexProcess({
    file,
    args: ['serve', 'dex.yaml'],
    io: { cwd: directory, env: { PATH: process.env.PATH }, stdout: stream, stderr: stream },
    logger: createLogger({ format: 'text', write: (line) => log.push(line) }),
  });
  t.after(() => dex[Symbol.asyncDispose]());
  return {
    dex,
    log,
    output: () => output,
    ids: () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').map(Number) : []),
  };
}

const isRunning = (id: number): boolean => {
  try {
    process.kill(id, 0);
    return true;
  } catch {
    return false;
  }
};

const nothing = async (): Promise<void> => undefined;

it('ends the old process before a new one starts', async (t) => {
  const { dex, ids, output } = start(t, 'echo "arguments: $@"; exec sleep 60');
  const seen: boolean[] = [];
  await dex.restart(nothing);
  await until(() => ids().length === 1);
  await dex.restart(async () => {
    seen.push(isRunning(ids()[0] ?? 0));
  });
  await until(() => ids().length === 2);
  assert.deepEqual(seen, [false]);
  assert.match(output(), /^arguments: serve dex.yaml\n/);
  await dex.stop();
  assert.ok(ids().every((id) => !isRunning(id)));
});

it('starts it again after a crash', async (t) => {
  const { dex, ids, log } = start(t, 'exit 3');
  await dex.restart(nothing);
  await until(() => log.length === 1);
  assert.match(log[0] ?? '', /dex has ended: exit status 3. It starts again in 1 s/);
  await until(() => ids().length === 2);
  await until(() => log.length === 2);
  assert.match(log[1] ?? '', /It starts again in 2 s/);
  // A new configuration may help, so there is no reason to wait for it.
  await dex.restart(nothing);
  await until(() => ids().length === 3);
  await until(() => log.length === 3);
  assert.match(log[2] ?? '', /It starts again in 1 s/);
  await dex.stop();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(ids().length, 3);
});

it('does not start it when the preparations fail', async (t) => {
  const { dex, ids } = start(t, 'exec sleep 60');
  await assert.rejects(
    dex.restart(() => Promise.reject(new Error('no space'))),
    /no space/,
  );
  await dex.restart(nothing);
  await until(() => ids().length === 1);
});

it('tells when there is no such program', async (t) => {
  const log: string[] = [];
  const dex = new DexProcess({
    file: '/does/not/exist',
    args: [],
    io: { cwd: '/', env: {}, stdout: process.stdout, stderr: process.stderr },
    logger: createLogger({ format: 'text', write: (line) => log.push(line) }),
  });
  t.after(() => dex.stop());
  await dex.restart(nothing);
  await until(() => log.length === 1);
  assert.match(log[0] ?? '', /ENOENT/);
});

it('does not start after it was closed', async (t) => {
  const { dex, ids } = start(t, 'exec sleep 60');
  const started = dex.restart(nothing);
  await dex[Symbol.asyncDispose]();
  await started;
  await dex.restart(nothing);
  assert.ok(ids().every((id) => !isRunning(id)));
  assert.ok(ids().length <= 1);
});
