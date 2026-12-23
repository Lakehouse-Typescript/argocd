/**
 * Compares the help and the errors of `argocd-k8s-auth` with those of the original. What it asks the clouds is
 * compared in `test/cloud`.
 *
 * `RECORD=1 node --test test/programs/k8s-auth.test.ts` runs the original again.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type Outcome, runProgram, startProgram, temporaryDirectory } from './support.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const NAME = 'argocd-k8s-auth';
const FIXTURE = join(import.meta.dirname, '../fixtures/cloud/k8s-auth.json');
const ENV = { PATH: '/nonexistent', HOME: '/nonexistent', TZ: 'UTC' };

const CALLS: readonly (readonly string[])[] = [
  [],
  ['--help'],
  ['-h'],
  ['aws', '--help'],
  ['gcp', '-h'],
  ['azure', '--help'],
  ['help'],
  ['help', 'aws'],
  ['foo'],
  ['aw'],
  ['AWS'],
  ['foo', 'aws'],
  ['--nope'],
  ['-x'],
  ['foo', '--nope'],
  ['aws', '--nope'],
  ['aws', 'foo', '--nope'],
  ['aws', '--cluster-name'],
  ['gcp', '--cluster-name', 'guestbook'],
  ['azure'],
  ['azure', 'foo'],
  ['completion'],
  ['completion', 'bash', '--help'],
  ['completion', 'zsh'],
  ['__complete', 'a'],
  ['__complete', 'aws', '--'],
];

const withoutTime = ({ status, stdout, stderr }: Outcome): Outcome => ({
  status,
  stdout,
  stderr: stderr.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, 'TIME'),
});

function askOriginal(args: readonly string[]): Outcome {
  const options = { env: { ...ENV, ARGOCD_BINARY_NAME: NAME }, encoding: 'utf8', timeout: 30_000 } as const;
  const { status, stdout, stderr } = spawnSync(ORIGINAL, args, options);
  return withoutTime({ status: status ?? -1, stdout, stderr });
}

const nameOf = (args: readonly string[]): string => args.join(' ') || 'no arguments';

if (process.env.RECORD) {
  const outcomes = Object.fromEntries(CALLS.map((args) => [nameOf(args), askOriginal(args)]));
  writeFileSync(FIXTURE, `${JSON.stringify(outcomes, undefined, 1)}\n`);
}
const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Outcome>;

describe(NAME, () => {
  for (const args of CALLS) {
    it(nameOf(args), async () => {
      const original = recorded[nameOf(args)];
      assert.ok(original, 'the original has not been recorded with this case: run the test with RECORD=1');
      assert.deepEqual(withoutTime(await runProgram(NAME, args, { env: ENV })), original);
    });
  }

  it('prints a token for EKS', async () => {
    const args = ['aws', '--cluster-name', 'guestbook'];
    const keys = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'throwaway-example-secret' };
    const { status, stdout, stderr } = await runProgram(NAME, args, {
      env: { ...ENV, ...keys, AWS_REGION: 'eu-west-1' },
    });
    assert.deepEqual([status, stderr], [0, '']);
    const [, time = '', token = ''] =
      /^\{"kind":"ExecCredential","apiVersion":"client\.authentication\.k8s\.io\/v1beta1","spec":\{"interactive":false\},"status":\{"expirationTimestamp":"([^"]+)","token":"k8s-aws-v1\.([\w-]+)"\}\}$/.exec(
        stdout,
      ) ?? [];
    assert.ok(Math.abs(Date.parse(time) - Date.now() - 14 * 60_000) < 5000, time);
    const url = new URL(Buffer.from(token, 'base64url').toString());
    assert.equal(url.host, 'sts.eu-west-1.amazonaws.com');
    assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host;x-k8s-aws-id');
  });

  it('stops when it is told to', async () => {
    const program = startProgram(NAME, ['aws', '--profile', 'nope'], { env: ENV });
    const start = performance.now();
    setTimeout(() => void program.stop(), 200);
    const { status, stdout } = await program.done;
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.ok(performance.now() - start < 5000);
  });

  it('runs a plugin for an unknown command', async (t) => {
    const directory = temporaryDirectory(t);
    const [plugin, result] = [join(directory, 'argocd-foo'), join(directory, 'result')];
    writeFileSync(plugin, `#!/bin/sh\necho "$@" > ${result}\nexit 7\n`);
    chmodSync(plugin, 0o755);
    const env = { ...ENV, PATH: `${directory}:/usr/bin:/bin` };
    const { status } = await runProgram(NAME, ['foo', 'a', '--b'], { env });
    assert.equal(status, 7);
    assert.equal(readFileSync(result, 'utf8'), 'a --b\n');
  });
});
