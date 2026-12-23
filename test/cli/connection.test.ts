/** Connections: certificates of the client, the callback of a login in the browser, and the server in this process. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createServer, type TLSSocket } from 'node:tls';
import { dial } from '../../src/cli/dial.ts';
import type { LocalServerOptions } from '../../src/cli/headless.ts';
import { runCli } from '../../src/cli/run.ts';
import { createCertificate } from '../git/support.ts';
import { testIo } from './support/compare.ts';
import { type Answers, ScriptedServer } from './support/scripted-server.ts';
import { answers } from './support/world.ts';

const home = mkdtempSync(join(tmpdir(), 'argocd-connection-'));
after(() => rmSync(home, { recursive: true, force: true }));
const [cert, key] = ['client.crt', 'client.key'].map((name) =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cli', name), 'utf8'),
) as [string, string];

/** True when somebody listens there. */
async function isOpen(port: number, host: string): Promise<boolean> {
  const socket = connect({ port, host });
  try {
    await once(socket, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

describe('certificates of the client', () => {
  it('are shown to the server', async () => {
    const server = createServer({
      ...createCertificate('localhost'),
      requestCert: true,
      rejectUnauthorized: false,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(typeof address === 'object' && address !== null);
    const accepted = once(server, 'secureConnection') as Promise<[TLSSocket]>;
    const { signal } = new AbortController();
    const target = { address: `127.0.0.1:${address.port}`, protocol: 'http/1.1', env: {}, signal } as const;
    const socket = await dial({ ...target, tls: { isInsecure: true, certificate: { cert, key } } });
    const [peer] = await accepted;
    assert.equal(peer.getPeerCertificate().subject.CN, 'client.example.com');
    socket.destroy();
    peer.destroy();
    server.close();
  });
});

describe('the callback of a login in the browser', () => {
  const PORT = 28_600;
  const settings: Answers = {
    ...answers,
    'SettingsService/Get': (_request, _call, address) => ({
      oidcConfig: { name: 'SSO', issuer: `http://${address}/sso`, clientID: 'argocd' },
    }),
  };
  const document = {
    issuer: 'http://{server}/sso',
    authorization_endpoint: 'http://{server}/sso/auth',
    token_endpoint: 'http://{server}/sso/token',
    response_types_supported: ['id_token'],
  };
  const pages = { '/sso/.well-known/openid-configuration': { body: JSON.stringify(document) } };

  async function login(
    flags: readonly string[],
    use: (url: URL) => Promise<void>,
    signal = new AbortController().signal,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const server = await ScriptedServer.start(settings, { pages });
    try {
      let used: Promise<void> | undefined;
      const openBrowser = async (url: string): Promise<void> => {
        used = use(new URL(url));
      };
      const io = testIo({ env: { HOME: home }, signal, openBrowser });
      const args = ['login', server.address, '--sso', '--plaintext', ...flags];
      const status = await runCli(args, io);
      await used;
      return { status, stdout: io.stdout.text, stderr: io.stderr.text };
    } finally {
      await server.close();
    }
  }
  const elsewhere = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ internal, family }) => !internal && family === 'IPv4')?.address;

  it('listens on this computer only and closes at the end', async () => {
    const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${encode({ alg: 'HS256' })}.${encode({ iss: 'x', sub: 'dev' })}.c2ln`;
    const { status, stdout, stderr } = await login(['--sso-port', String(PORT)], async (url) => {
      const callback = url.searchParams.get('redirect_uri') ?? '';
      assert.equal(callback, `http://localhost:${PORT}/auth/callback`);
      if (elsewhere !== undefined) assert.equal(await isOpen(PORT, elsewhere), false);
      assert.equal((await fetch(`http://localhost:${PORT}/other`)).status, 404);
      const first = await fetch(callback);
      assert.match(await first.text(), /window\.location\.hash/);
      const query = new URLSearchParams({
        state: url.searchParams.get('state') ?? '',
        id_token: token,
      });
      assert.equal((await fetch(`${callback}?${query}`)).status, 200);
    });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Authentication successful\n'dev' logged in successfully/);
    assert.equal(await isOpen(PORT, 'localhost'), false);
  });

  it('refuses another state and closes', async () => {
    const { status, stderr } = await login(['--sso-port', String(PORT)], async (url) => {
      const answer = await fetch(`${url.searchParams.get('redirect_uri')}?state=guessed&id_token=e30.e30.x`);
      assert.equal(answer.status, 400);
      assert.equal(await answer.text(), 'Unknown state nonce\n');
    });
    assert.equal(status, 1);
    assert.match(stderr, /Unknown state nonce/);
    assert.equal(await isOpen(PORT, 'localhost'), false);
  });

  it('closes when the user interrupts the command', async () => {
    const controller = new AbortController();
    const interrupt = async (): Promise<void> => controller.abort(new Error('signal interrupt'));
    const { status } = await login(['--sso-port', String(PORT)], interrupt, controller.signal);
    assert.equal(status, 1);
    assert.equal(await isOpen(PORT, 'localhost'), false);
  });

  it('shows the address when it shall not open the browser', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('signal interrupt')), 1000);
    const flags = ['--sso-port', String(PORT), '--sso-launch-browser=false'];
    const { stdout } = await login(flags, () => assert.fail('opened'), controller.signal);
    assert.match(
      stdout,
      /To authenticate, copy-and-paste the following URL into your preferred browser: http:\/\/\S+\/sso\/auth\?/,
    );
  });
});

describe('the server in this process', () => {
  writeFileSync(
    join(home, 'kubeconfig'),
    `apiVersion: v1
clusters: [{name: a, cluster: {server: 'https://k8s.example.com'}}]
contexts: [{name: a, context: {cluster: a, user: a, namespace: argocd}}]
current-context: a
users: [{name: a, user: {token: kube-token}}]
`,
  );

  it('answers --core and is closed at the end', async () => {
    const server = await ScriptedServer.start(answers);
    const started: LocalServerOptions[] = [];
    let closed = 0;
    const io = testIo({
      env: { HOME: home, KUBECONFIG: join(home, 'kubeconfig') },
      startServer: async (options) => {
        started.push(options);
        return {
          address: server.address,
          [Symbol.asyncDispose]: async () => {
            closed++;
          },
        };
      },
    });
    const args = ['app', 'list', '-o', 'name', '--core', '--redis-name', 'cache'];
    assert.equal(await runCli(args, io), 0, io.stderr.text);
    await server.close();
    assert.ok(io.stdout.text.includes('guestbook'));
    assert.equal(closed, 1);
    const [options] = started;
    assert.deepEqual(
      [options?.address, options?.port, options?.namespace, options?.connection.server, options?.names.redis],
      ['localhost', 0, 'argocd', 'https://k8s.example.com', 'cache'],
    );
  });

  it('is missing in programs without one', async () => {
    const io = testIo({ env: { HOME: home, KUBECONFIG: join(home, 'kubeconfig') } });
    assert.equal(await runCli(['app', 'list', '--core'], io), 1);
    assert.match(io.stderr.text, /this program has no API server for --core/);
  });
});
