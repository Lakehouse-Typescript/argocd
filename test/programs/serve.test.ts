/** Programs that are chosen by the first argument, and the one that has all of Argo CD in one process. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { ArgoCdClient, VERSION } from '../../src/index.ts';
import { programNames } from '../../src/programs/index.ts';
import { Installation, NAMESPACE } from '../controller/support/installation.ts';
import { until } from '../rpc/support.ts';
import { runProgram, startProgram, temporaryDirectory } from './support.ts';

const NAME = 'argocd-typescript';
const HOME = { env: { HOME: '/nowhere' } };

/** A kubeconfig for a cluster in memory. */
function kubeconfigOf(t: TestContext, server: string): string {
  const file = join(temporaryDirectory(t), 'config');
  const config = {
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'test',
    contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
    clusters: [{ name: 'test', cluster: { server } }],
    users: [{ name: 'test', user: {} }],
  };
  writeFileSync(file, JSON.stringify(config));
  return file;
}

describe('argocd-typescript', () => {
  it('starts the program that the first argument names', async () => {
    const { status, stdout } = await runProgram(NAME, ['argocd-repo-server', '--help']);
    assert.equal(status, 0);
    assert.match(stdout, /^ {2}argocd-repo-server \[flags\]$/m);
  });

  it('is the client otherwise', async () => {
    const { status, stdout } = await runProgram(NAME, ['version', '--client', '--short'], HOME);
    assert.equal(status, 0);
    assert.match(stdout, /^argocd: v3\./);
  });

  it('lists the programs before the commands of the client', async () => {
    for (const args of [[], ['--help'], ['help']]) {
      const { status, stdout } = await runProgram(NAME, args, HOME);
      assert.equal(status, 0);
      const [introduction = '', client = ''] = stdout.split('argocd controls an Argo CD server');
      for (const name of ['serve', ...programNames]) assert.match(introduction, new RegExp(`\\b${name}\\b`));
      assert.match(client, /^ {2}appset /m);
    }
    const { stdout } = await runProgram(NAME, ['app', '--help'], HOME);
    assert.match(stdout, /^Manage applications/);
  });

  it('tells its version, and that of the original', async () => {
    const { status, stdout } = await runProgram(NAME, ['--version'], HOME);
    assert.deepEqual(
      { status, stdout },
      { status: 0, stdout: `argocd-typescript ${VERSION} (Argo CD 3.6.7)\n` },
    );
    const file = readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8');
    assert.equal(VERSION, JSON.parse(file).version);
  });

  it('knows no other commands than the original under its name', async () => {
    for (const command of ['serve', 'argocd-server']) {
      const { status, stderr, stdout } = await runProgram('argocd', [command], HOME);
      assert.notEqual(status, 0);
      assert.match(stdout + stderr, new RegExp(`unknown command "?${command}`));
    }
  });
});

describe('completion', () => {
  for (const name of programNames)
    it(`of ${name}`, async () => {
      const { status, stdout } = await runProgram(name, ['completion', 'bash'], HOME);
      assert.equal(status, 0);
      assert.match(stdout, new RegExp(`^# bash completion V2 for ${name} `));
      const answer = await runProgram(name, ['__complete', '--hel'], HOME);
      assert.match(answer.stdout, new RegExp(`^--help\\thelp for ${name}$`, 'm'));
    });
});

describe('argocd-typescript serve', () => {
  it('runs everything until it is told to stop', async (t) => {
    const installation = await Installation.start(t);
    installation.putApplication('web', {});
    const kubeconfig = kubeconfigOf(t, installation.api.connection.server);
    const program = startProgram(NAME, [
      'serve',
      ...['--kubeconfig', kubeconfig, '--namespace', NAMESPACE, '--port', '0', '--disable-auth'],
    ]);
    t.after(() => program.stop());
    let url = '';
    await until(() => {
      url = /runs at (\S+)/.exec(program.output())?.[1] ?? '';
      return url !== '';
    }, 'the address is known');
    const client = new ArgoCdClient({ server: url });
    t.after(() => client.close());
    const { items } = await client.applications.list({});
    assert.deepEqual(
      items.map(({ metadata }) => metadata?.name),
      ['web'],
    );
    assert.equal((await program.stop()).status, 0);
    await assert.rejects(client.applications.list({}), { code: 'UNAVAILABLE' });
  });

  it('tells what is missing', async (t) => {
    const installation = await Installation.start(t);
    const kubeconfig = kubeconfigOf(t, installation.api.connection.server);
    const { status, stderr } = await runProgram(NAME, [
      'serve',
      ...['--kubeconfig', kubeconfig, '--namespace', 'empty', '--port', '0'],
    ]);
    assert.equal(status, 20);
    assert.match(stderr, /install/);
  });
});
