/**
 * The controller and the repo server, as separate programs with a real cluster and Redis, do the same as the original.
 *
 * It needs a cluster that may be used for anything (`KUBECONFIG_TEST`) and the test data of the original (`TESTDATA`, the
 * directory `test/e2e/testdata` of Argo CD). It takes about ten minutes. `node test/e2e/support/run.ts original` makes the
 * recording.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { needsCluster } from '../cluster/support/k3s.ts';
import { temporaryDirectory } from '../git/support.ts';
import { compareRecordings, metricNames, type Recording } from './support/compare.ts';

const FIXTURE = join(import.meta.dirname, '../fixtures/e2e/controller.json.gz');
/** Scenarios that differ are played again, since the moment at which one looks at an application matters. */
const ATTEMPTS = 3;

/** Metrics of libraries that we do not have. */
const FOREIGN = /^(go|promhttp|process|certwatcher|controller_runtime)_|^argocd_kubectl_transport_/;

async function play(t: TestContext, names: readonly string[]): Promise<Recording> {
  const output = join(temporaryDirectory(), 'recording.json');
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, 'support/run.ts'), 'ours/ours', output, ...names],
    { stdio: ['ignore', 'ignore', 'pipe'], signal: t.signal },
  );
  let log = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    log = (log + text).slice(-10_000);
  });
  const [status] = (await once(child, 'close')) as [number];
  assert.equal(status, 0, log);
  return JSON.parse(readFileSync(output, 'utf8')) as Recording;
}

const skip = needsCluster.skip || (process.env['TESTDATA'] === undefined && 'TESTDATA is not set');

test('applications go through the same states', { skip }, async (t) => {
  const expected = JSON.parse(String(gunzipSync(readFileSync(FIXTURE)))) as Recording;
  const first = await play(t, []);
  assert.deepEqual(Object.keys(first.results).sort(), Object.keys(expected.results).sort());
  let differences = compareRecordings(first, expected);
  for (let attempt = 1; attempt < ATTEMPTS && Object.keys(differences).length > 0; attempt++) {
    const names = Object.keys(differences);
    t.diagnostic(`again: ${names.join(', ')}`);
    differences = compareRecordings(await play(t, names), expected);
  }
  assert.deepEqual(differences, {});

  const own = metricNames(first.metrics);
  const missing = [...metricNames(expected.metrics)].filter((name) => !own.has(name) && !FOREIGN.test(name));
  assert.deepEqual(missing, []);
});
