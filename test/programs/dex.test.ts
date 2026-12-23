import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { until } from '../cache/support.ts';
import { startApi } from '../cluster/support/cache.ts';
import type { FakeApiServer } from '../cluster/support/fake-api-server.ts';
import { messagesOf, runProgram, startProgram, temporaryDirectory } from './support.ts';

const CONFIG_FILE = '/tmp/dex.yaml';
const FILES = [CONFIG_FILE, '/tmp/tls.crt', '/tmp/tls.key'];

const LABELS = { 'app.kubernetes.io/part-of': 'argocd' };
const configMap = (dexConfig: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'argocd-cm', namespace: 'argocd', labels: LABELS },
  data: { url: 'https://argocd.example.com', 'dex.config': dexConfig },
});
const secret: KubernetesObject = {
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name: 'argocd-secret', namespace: 'argocd', labels: LABELS },
  data: Object.fromEntries(
    Object.entries({ 'server.secretkey': 'signing-key', 'dex.github': 'from-the-secret' }).map(
      ([key, value]) => [key, btoa(value)],
    ),
  ),
};
const connector = (id: string): string =>
  `connectors:\n- {type: github, id: ${id}, name: GitHub, config: {clientID: me, clientSecret: $dex.github}}\n`;

/** A cluster with the settings, and a program `dex` that only writes down how it was started. */
async function prepare(t: TestContext, dexConfig: string) {
  const api = await startApi(t, configMap(dexConfig), secret);
  const directory = temporaryDirectory(t);
  const starts = join(directory, 'starts');
  writeFileSync(
    join(directory, 'dex'),
    `#!/bin/sh\necho "$@ $(grep -c clientSecret ${CONFIG_FILE})" >> ${starts}\nexec sleep 60\n`,
  );
  chmodSync(join(directory, 'dex'), 0o700);
  t.after(() => {
    for (const file of FILES) rmSync(file, { force: true });
  });
  return {
    api,
    args: (...more: string[]) => ['--server', api.connection.server, '--namespace', 'argocd', ...more],
    env: { PATH: `${directory}:${process.env.PATH}` },
    starts: () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n') : []),
  };
}

const configure = (api: FakeApiServer, dexConfig: string): void => {
  api.put(configMap(dexConfig));
};

describe('argocd-dex', () => {
  it('runs Dex and follows the settings', async (t) => {
    const { api, args, env, starts } = await prepare(t, connector('one'));
    const program = startProgram('argocd-dex', ['rundex', ...args('--loglevel', 'debug')], { env });
    t.after(() => program.stop());
    await until(() => starts().length === 1);
    assert.deepEqual(starts(), [`serve ${CONFIG_FILE} 1`]);
    assert.match(readFileSync(CONFIG_FILE, 'utf8'), /clientSecret: from-the-secret/);
    for (const file of FILES) assert.equal(statSync(file).mode & 0o777, 0o600, file);

    configure(api, connector('two'));
    await until(() => starts().length === 2);
    assert.match(readFileSync(CONFIG_FILE, 'utf8'), /id: two/);

    configure(api, 'connectors:\n- {id: github}\n');
    await program.logs('The new configuration for dex is not used');
    assert.equal(starts().length, 2);

    configure(api, '');
    await program.logs('dex is not configured');

    const { status, stderr } = await program.stop();
    assert.equal(status, 0);
    assert.equal(messagesOf(stderr).at(-1), 'clean shutdown');
    assert.ok(!stderr.includes('from-the-secret'), 'the log must not have secrets');
  });

  it('prints the configuration without the secrets of its clients', async (t) => {
    const { args, env } = await prepare(t, connector('one'));
    const { status, stdout } = await runProgram('argocd-dex', ['gendexcfg', ...args()], { env });
    assert.equal(status, 0);
    assert.match(stdout, /issuer: https:\/\/argocd\.example\.com\/api\/dex/);
    const secrets = [...stdout.matchAll(/^ +(?:- )?secret: (.*)$/gm)].map(([, value]) => value);
    assert.ok(secrets.length > 0 && secrets.every((value) => /^['"]?\*{6}['"]?$/.test(value ?? '')));
  });

  it('writes the configuration to a file that only its user can read', async (t) => {
    const { args, env } = await prepare(t, connector('one'));
    const cwd = temporaryDirectory(t);
    const options = { env, cwd };
    const { status, stdout } = await runProgram(
      'argocd-dex',
      ['gendexcfg', ...args('-o', 'dex.yaml')],
      options,
    );
    assert.deepEqual({ status, stdout }, { status: 0, stdout: '' });
    assert.equal(statSync(join(cwd, 'dex.yaml')).mode & 0o777, 0o600);
  });

  it('needs the program dex', async (t) => {
    const { args } = await prepare(t, connector('one'));
    const { status, stderr } = await runProgram('argocd-dex', ['rundex', ...args()], {
      env: { PATH: '/does/not/exist' },
    });
    assert.equal(status, 20);
    assert.match(messagesOf(stderr).at(-1) ?? '', /executable file not found/);
  });
});
