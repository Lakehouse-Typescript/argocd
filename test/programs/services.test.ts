/** Starts the server programs, uses them for a moment, and stops them. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, it, type TestContext } from 'node:test';
import type { ConnectionOptions } from 'node:tls';
import { program, serviceCommand } from '../../src/programs/program.ts';
import { RpcClient } from '../../src/rpc/client.ts';
import { generateSelfSigned } from '../../src/settings/key-pair.ts';
import { Installation, NAMESPACE } from '../controller/support/installation.ts';
import { serve, TestRepository } from '../git/support.ts';
import { until } from '../rpc/support.ts';
import { messagesOf, type RunningProgram, runProgram, startProgram, temporaryDirectory } from './support.ts';

/** Nothing listens there. The programs also work without a cache, only slower. */
const NO_REDIS = ['--redis', '127.0.0.1:1'];

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return typeof address === 'object' && address ? address.port : 0;
}

/** Starts a program that is stopped after the test if the test has not done so. */
function start(t: TestContext, ...parameters: Parameters<typeof startProgram>): RunningProgram {
  const program = startProgram(...parameters);
  t.after(() => program.stop());
  return program;
}

async function stopsCleanly(program: RunningProgram): Promise<void> {
  const { status, stderr } = await program.stop();
  assert.equal(status, 0, stderr);
  assert.deepEqual(messagesOf(stderr).slice(-1), ['clean shutdown']);
}

const get = async (port: number, path: string): Promise<{ status: number; text: string }> => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: response.status, text: await response.text() };
};

/** Starts a server for gRPC and waits until it listens. */
async function startGrpc(t: TestContext, name: string, args: readonly string[], env = {}) {
  const [port, metricsPort] = [await freePort(), await freePort()];
  const program = start(
    t,
    name,
    [...args, '--port', `${port}`, '--metrics-port', `${metricsPort}`, '--address', '127.0.0.1'],
    { env: { ARGOCD_GPG_ENABLED: 'false', ...env } },
  );
  await program.logs('is listening on');
  return { program, port, metricsPort };
}

/** The version that a server tells a client, or the error. */
async function versionOf(port: number, tls: false | ConnectionOptions): Promise<string> {
  const client = new RpcClient({ address: `localhost:${port}`, tls, attempts: 1 });
  try {
    return (await client.service('version.VersionService').version({})).Version ?? '';
  } finally {
    await client.close();
  }
}

/** The options of a program that works in the fake cluster of an installation. */
const inCluster = ({ connection }: { connection: { server: string } }): string[] => [
  '--server',
  connection.server,
  '--namespace',
  NAMESPACE,
];

describe('argocd-repo-server', () => {
  it('encrypts, tells that it is healthy, and counts calls', async (t) => {
    const { program, port, metricsPort } = await startGrpc(t, 'argocd-repo-server', NO_REDIS);
    assert.match(await versionOf(port, { rejectUnauthorized: false }), /^v3\./);
    assert.deepEqual(await get(metricsPort, '/healthz?full=true'), { status: 200, text: 'ok\n' });
    const metrics = await get(metricsPort, '/metrics');
    assert.match(metrics.text, /^grpc_server_handled_total\{.*grpc_method="Version".*\} 1$/m);
    assert.ok(messagesOf(program.log()).includes('Generating self-signed TLS certificate for this session'));
    await stopsCleanly(program);
  });

  it('only talks to clients with a certificate when it has an authority for them', async (t) => {
    const directory = temporaryDirectory(t);
    const authority = await generateSelfSigned({
      hosts: ['clients'],
      organization: 'Test',
      usage: 'client',
      isCa: true,
    });
    writeFileSync(join(directory, 'ca.crt'), authority.certificate);
    const { program, port, metricsPort } = await startGrpc(t, 'argocd-repo-server', [
      ...NO_REDIS,
      '--client-ca-path',
      join(directory, 'ca.crt'),
    ]);
    const { certificate: cert, privateKey: key } = authority;
    assert.match(await versionOf(port, { rejectUnauthorized: false, cert, key }), /^v3\./);
    await assert.rejects(versionOf(port, { rejectUnauthorized: false }), { code: 'UNAVAILABLE' });
    const other = await generateSelfSigned({ hosts: ['clients'], organization: 'Test', usage: 'client' });
    await assert.rejects(
      versionOf(port, { rejectUnauthorized: false, cert: other.certificate, key: other.privateKey }),
      { code: 'UNAVAILABLE' },
    );
    assert.equal((await get(metricsPort, '/healthz?full=true')).status, 200);
    await stopsCleanly(program);
  });

  it('uses the certificate of its directory', async (t) => {
    const directory = temporaryDirectory(t);
    const pair = await generateSelfSigned({ hosts: ['localhost'], organization: 'Test', isCa: true });
    mkdirSync(join(directory, 'reposerver/tls'), { recursive: true });
    writeFileSync(join(directory, 'reposerver/tls/tls.crt'), pair.certificate);
    writeFileSync(join(directory, 'reposerver/tls/tls.key'), pair.privateKey);
    const { port } = await startGrpc(t, 'argocd-repo-server', NO_REDIS, {
      ARGOCD_APP_CONF_PATH: directory,
    });
    assert.match(await versionOf(port, { ca: pair.certificate }), /^v3\./);
  });

  it('lists the ciphers', async () => {
    const { status, stdout } = await runProgram('argocd-repo-server', [...NO_REDIS, '--tlsciphers', 'list']);
    assert.equal(status, 0);
    assert.match(stdout, /^Supported TLS ciphers:\n\* TLS_AES_128_GCM_SHA256 \(TLS versions: 1\.3\)\n/);
  });

  for (const [args, message] of [
    [['--tlsminversion', '1.4'], /invalid|not valid TLS version/],
    [['--tlsminversion', '1.3', '--tlsmaxversion', '1.2'], /must not be higher than maximum/],
    [['--tlsciphers', 'NOPE'], /invalid cipher suite specified: NOPE/],
    [['--tlscurvepreferences', 'NOPE'], /invalid TLS curve preference: NOPE/],
    [['--streamed-manifest-max-tar-size', 'much'], /much|quantit/],
    [['--port', '70000'], /port/i],
  ] as const) {
    it(`does not start with ${args.join(' ')}`, async () => {
      const metrics = ['--metrics-port', '0', '--address', '127.0.0.1'];
      const { status, stderr } = await runProgram('argocd-repo-server', [...NO_REDIS, ...metrics, ...args], {
        env: { ARGOCD_GPG_ENABLED: 'false' },
      });
      assert.notEqual(status, 0);
      assert.match(messagesOf(stderr).at(-1) ?? '', message);
    });
  }

  it('stops when it is told so before it has started', async () => {
    const program = startProgram('argocd-repo-server', [...NO_REDIS, '--port', '0', '--metrics-port', '0']);
    assert.equal((await program.stop()).status, 0);
  });
});

describe('argocd-commit-server', () => {
  it('starts and stops', async (t) => {
    const { program, port, metricsPort } = await startGrpc(t, 'argocd-commit-server', []);
    assert.match(await versionOf(port, false), /^v3\./);
    assert.equal((await get(metricsPort, '/healthz?full=true')).status, 200);
    await stopsCleanly(program);
  });
});

describe('argocd-cmp-server', () => {
  it('serves a plugin', async (t) => {
    const directory = temporaryDirectory(t);
    writeFileSync(
      join(directory, 'plugin.yaml'),
      `apiVersion: argoproj.io/v1alpha1
kind: ConfigManagementPlugin
metadata: {name: echo}
spec:
  version: v1.0
  generate: {command: [echo, '{}']}
`,
    );
    const program = start(t, 'argocd-cmp-server', ['--config-dir-path', directory], {
      env: { ARGOCD_PLUGINSOCKFILEPATH: directory, ARGOCD_CMP_WORKDIR: directory },
    });
    await program.logs('echo-v1.0');
    const socket = join(directory, 'echo-v1.0.sock');
    for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise((done) => setTimeout(done, 10));
    assert.ok(existsSync(socket));
    await stopsCleanly(program);
    assert.ok(!existsSync(socket));
  });
});

/** Nothing listens there, and it is not needed. */
const REPO_SERVER = '127.0.0.1:1';

describe('a service that is stopped while it starts', () => {
  const service = (start: Parameters<typeof serviceCommand>[0]['start']): RunningProgram =>
    startProgram(program(serviceCommand({ name: 'service', flags: () => ({}), start })), []);

  it('closes what it opens afterwards', async () => {
    const closed: string[] = [];
    let open = (): void => undefined;
    const opening = new Promise<void>((resolve) => {
      open = resolve;
    });
    const running = service(async (cli) => {
      cli.use({ [Symbol.dispose]: () => closed.push('first') });
      await opening;
      cli.use({ [Symbol.dispose]: () => closed.push('late') });
      closed.push('not reached');
      return undefined;
    });
    setTimeout(open, 50);
    assert.equal((await running.stop()).status, 0);
    assert.deepEqual(closed, ['first', 'late']);
  });

  it('does not wait for ever', async () => {
    const running = service(() => new Promise(() => undefined));
    assert.equal((await running.stop()).status, 0);
  });
});

describe('programs in a cluster', () => {
  it('make applications from an ApplicationSet', async (t) => {
    const { api } = await Installation.start(t);
    api.put({
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'ApplicationSet',
      metadata: { name: 'set', namespace: NAMESPACE },
      spec: {
        generators: [{ list: { elements: [{ name: 'one' }, { name: 'two' }] } }],
        template: {
          metadata: { name: '{{name}}' },
          spec: {
            project: 'default',
            source: { repoURL: 'https://git.example.com/apps.git', path: '{{name}}' },
            destination: { name: 'test', namespace: 'web' },
          },
        },
      },
    });
    const [metrics, probes, webhook] = [await freePort(), await freePort(), await freePort()];
    const program = start(t, 'argocd-applicationset-controller', [
      ...inCluster(api),
      ...['--argocd-repo-server', REPO_SERVER, '--repo-server-plaintext'],
      ...['--metrics-addr', `127.0.0.1:${metrics}`, '--probe-addr', `127.0.0.1:${probes}`],
      ...['--webhook-addr', `127.0.0.1:${webhook}`],
    ]);
    const names = (): (string | undefined)[] =>
      api.list('argoproj.io/v1alpha1', 'Application').map(({ metadata }) => metadata?.name);
    await until(() => names().length === 2, 'there are two applications');
    assert.deepEqual(names().sort(), ['one', 'two']);
    await program.logs('Starting webhook server');
    assert.equal((await get(probes, '/readyz')).status, 200);
    assert.match((await get(metrics, '/metrics')).text, /^argocd_appset_info\{.*name="set".*\} 1$/m);
    const answer = await fetch(`http://127.0.0.1:${webhook}/api/webhook`, { method: 'POST', body: '{}' });
    assert.equal(answer.status, 400);
    await stopsCleanly(program);
  });

  it('send notifications', async (t) => {
    const installation = await Installation.start(t);
    const { api } = installation;
    const received: string[] = [];
    const url = await serve(async (request, response) => {
      received.push(await text(request));
      response.end();
    });
    api.put({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'argocd-notifications-cm', namespace: NAMESPACE },
      data: {
        'service.webhook.test': `url: ${url}\n`,
        'template.hello': 'webhook:\n  test:\n    method: POST\n    body: "hello {{.app.metadata.name}}"\n',
        'trigger.always': "- when: 'true'\n  send: [hello]\n",
      },
    });
    api.put({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'argocd-notifications-secret', namespace: NAMESPACE },
    });
    installation.putApplication('web', {
      metadata: { annotations: { 'notifications.argoproj.io/subscribe.always.test': '' } },
    });
    const program = start(t, 'argocd-notifications', [
      ...inCluster(api),
      ...['--argocd-repo-server', REPO_SERVER, '--argocd-repo-server-plaintext'],
      ...['--metrics-port', String(await freePort())],
    ]);
    await until(() => received.length === 1, 'there is a notification');
    assert.deepEqual(received, ['hello web']);
    await stopsCleanly(program);
  });

  it('compare an application with its repository', async (t) => {
    const repository = new TestRepository();
    const revision = repository.commit({
      'web/map.yaml': 'kind: ConfigMap\napiVersion: v1\nmetadata: {name: a}\ndata: {key: value}\n',
    });
    const repoServer = await startGrpc(t, 'argocd-repo-server', [
      ...NO_REDIS,
      '--disable-tls',
      '--client-ca-path',
      '',
    ]);
    const installation = await Installation.start(t);
    installation.putApplication('web', {
      spec: { source: { repoURL: repository.url, path: 'web', targetRevision: 'master' } },
    });
    const metricsPort = await freePort();
    const controller = start(t, 'argocd-application-controller', [
      ...inCluster(installation.api),
      ...NO_REDIS,
      ...['--repo-server', `127.0.0.1:${repoServer.port}`, '--repo-server-plaintext'],
      ...['--metrics-port', String(metricsPort)],
    ]);
    await controller.logs('Updated sync status');
    await until(
      () => installation.application('web')?.status?.sync?.status === 'OutOfSync',
      'the application is out of sync',
    );
    assert.equal(installation.application('web')?.status?.sync?.revision, revision);
    const metrics = await get(metricsPort, '/metrics');
    assert.match(metrics.text, /^argocd_app_info\{.*name="web".*sync_status="OutOfSync".*\} 1$/m);
    await stopsCleanly(controller);
    await stopsCleanly(repoServer.program);
  });

  it('serve the API and the user interface', async (t) => {
    const installation = await Installation.start(t);
    installation.putApplication('web', {});
    const [port, metricsPort] = [await freePort(), await freePort()];
    const program = start(t, 'argocd-server', [
      ...inCluster(installation.api),
      ...NO_REDIS,
      ...['--repo-server', REPO_SERVER, '--repo-server-plaintext', '--insecure', '--disable-auth'],
      ...['--port', String(port), '--metrics-port', String(metricsPort), '--address', '127.0.0.1'],
      ...['--staticassets', ''],
    ]);
    await program.logs('serving on port');
    assert.deepEqual(await get(port, '/healthz'), { status: 200, text: 'ok\n' });
    const { status, text } = await get(port, '/api/v1/applications?fields=items.metadata.name');
    assert.equal(status, 200);
    assert.deepEqual((JSON.parse(text) as { items: unknown }).items, [{ metadata: { name: 'web' } }]);
    assert.match(await versionOf(port, false), /^v3\./);
    assert.match((await get(metricsPort, '/metrics')).text, /^grpc_server_handled_total\{/m);
    await stopsCleanly(program);
  });
});
