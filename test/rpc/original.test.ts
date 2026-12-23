/** Talks to the original's programs. Skipped where they are not installed; ARGOCD is the path of its binary. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { promisify } from 'node:util';
import type { Application } from '../../src/api/types.ts';
import { sleep } from '../../src/async.ts';
import type { ManifestRequestWithFiles } from '../../src/repo/types.ts';
import { apiHandlers } from '../../src/rpc/api-handlers.ts';
import { Dispatcher, type ServiceImplementations } from '../../src/rpc/dispatch.ts';
import { RpcServer, type RpcServerOptions } from '../../src/rpc/server.ts';
import { RpcError, Status } from '../../src/rpc/status.ts';
import { createCertificate } from '../git/support.ts';
import { partly, startClient, streamOf } from './support.ts';

const ARGOCD = process.env.ARGOCD ?? '/opt/oracle/bin/argocd';
const REDIS = '/usr/bin/redis-server';
const skip = existsSync(ARGOCD) && existsSync(REDIS) ? false : 'the original is not installed';

const run = promisify(execFile);

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A token that the client can read. */
const tokenOf = (sub: string): string =>
  [{ alg: 'HS256' }, { sub, iss: 'argocd' }, 'signature']
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');

const guestbook: Application = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: { name: 'guestbook', namespace: 'argocd', creationTimestamp: '2026-01-02T03:04:05Z' },
  spec: {
    project: 'default',
    destination: { server: 'https://kubernetes.default.svc', namespace: 'default' },
    source: { repoURL: 'https://example.com/guestbook.git', path: '.' },
  },
  status: {
    health: { status: 'Healthy' },
    sync: { status: 'Synced', comparedTo: { destination: {}, source: { repoURL: '' } } },
  },
};

/** What the commands below need from an API server. */
function services(seen: string[]): ServiceImplementations {
  return {
    'version.VersionService': { version: async () => ({ Version: 'v3.6.7+test' }) },
    'cluster.SettingsService': partly('cluster.SettingsService', {
      get: async () => ({ url: 'https://example.com' }),
    }),
    'session.SessionService': partly('session.SessionService', {
      async create({ username, password }) {
        if (password !== 'secret') throw new RpcError(Status.Unauthenticated, 'Invalid username or password');
        return { token: tokenOf(username ?? '') };
      },
    }),
    'application.ApplicationService': partly('application.ApplicationService', {
      async list(_query, call) {
        seen.push(call.metadata.get('token') ?? '');
        return { metadata: {}, items: [guestbook] };
      },
      async *podLogs({ name }) {
        for (const content of [`logs of ${name}`, 'größe', ''])
          yield {
            content,
            timeStamp: '2026-01-02T03:04:05Z',
            last: content === '',
            timeStampStr: '',
            podName: 'web-1',
          };
      },
    }),
  };
}

test('the command line client works with our server', { skip }, async (t) => {
  const tls = createCertificate('localhost');
  const seen: string[] = [];
  const start = async (rootPath: string, options: Partial<RpcServerOptions>): Promise<string> => {
    const dispatcher = new Dispatcher({ services: services(seen) });
    const server = new RpcServer({ dispatcher, ...apiHandlers({ dispatcher, rootPath }), ...options });
    t.after(() => server.close(100));
    const address = await server.listen({ port: 0 });
    assert.ok(typeof address === 'object');
    return `localhost:${address.port}`;
  };
  const plain = await start('', {});
  const secure = await start('', { tls });
  const below = await start('argo-cd', { tls });
  const home = temporaryDirectory(t);
  const certificate = join(home, 'server.crt');
  writeFileSync(certificate, tls.cert);
  const modes = [
    [plain, '--plaintext'],
    [plain, '--plaintext', '--grpc-web'],
    [secure, '--insecure'],
    [secure, '--insecure', '--grpc-web'],
    [secure],
    [secure, '--grpc-web'],
    [below, '--insecure', '--grpc-web-root-path', 'argo-cd'],
  ];
  await Promise.all(
    modes.map(async ([address = '', ...options], i) => {
      const cli = async (...args: string[]): Promise<string> => {
        const config = join(home, `config-${i}`);
        const env = { HOME: home, PATH: process.env.PATH, SSL_CERT_FILE: certificate };
        return (await run(ARGOCD, [...args, '--config', config, ...options], { env, timeout: 15_000 }))
          .stdout;
      };
      const login = (password: string) =>
        cli('login', address, '--username', 'admin', '--password', password);
      await assert.rejects(login('wrong'), /code = Unauthenticated desc = Invalid username or password/);
      assert.match(await login('secret'), /'admin' logged in successfully/);
      assert.match(await cli('version', '--short'), /argocd-server: v3\.6\.7\+test\n/);
      assert.equal(await cli('app', 'list', '-o', 'name'), 'argocd/guestbook\n');
      assert.equal(await cli('app', 'logs', 'guestbook'), 'logs of guestbook\ngröße\n');
    }),
  );
  assert.deepEqual([...new Set(seen)], [tokenOf('admin')]);
});

/** A port that nobody uses at the moment. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return typeof address === 'object' && address !== null ? address.port : 0;
}

/** Starts a program that is stopped after the test. */
function startProgram(t: TestContext, path: string, args: string[], env: NodeJS.ProcessEnv = {}): void {
  const child = spawn(path, args, { env: { PATH: process.env.PATH, ...env }, stdio: 'ignore' });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
}

test('our client works with the repo server', { skip }, async (t) => {
  const directory = temporaryDirectory(t);
  const repository = join(directory, 'guestbook');
  const manifest = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'guestbook' },
    data: { a: 'größe' },
  };
  mkdirSync(repository);
  writeFileSync(join(repository, 'map.json'), JSON.stringify(manifest));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      cwd: repository,
    });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  const revision = String(git('rev-parse', 'HEAD')).trim();

  const [redis, port, metrics] = [await freePort(), await freePort(), await freePort()];
  startProgram(t, REDIS, ['--port', String(redis), '--dir', directory, '--bind', '127.0.0.1', '--save', '']);
  for (const name of ['tls', 'ssh', 'plugins']) mkdirSync(join(directory, name));
  const args = ['--port', String(port), '--metrics-port', String(metrics), '--redis', `127.0.0.1:${redis}`];
  startProgram(
    t,
    ARGOCD,
    [...args, '--address', '127.0.0.1', '--metrics-address', '127.0.0.1', '--client-ca-path', ''],
    {
      // The directory also has the scripts that the server calls.
      PATH: `${dirname(ARGOCD)}:${process.env.PATH}`,
      ARGOCD_BINARY_NAME: 'argocd-repo-server',
      ARGOCD_GPG_ENABLED: 'false',
      ARGOCD_TLS_DATA_PATH: join(directory, 'tls'),
      ARGOCD_SSH_DATA_PATH: join(directory, 'ssh'),
      ARGOCD_PLUGINSOCKFILEPATH: join(directory, 'plugins'),
      HOME: directory,
      TMPDIR: directory,
    },
  );
  const client = startClient(t, `127.0.0.1:${port}`, { tls: { rejectUnauthorized: false }, attempts: 1 });
  for (let i = 0; (await client.check().catch(() => 'UNKNOWN')) !== 'SERVING'; i++) {
    assert.ok(i < 100, 'the repo server does not start');
    await sleep(100);
  }
  assert.match((await client.service('version.VersionService').version()).Version ?? '', /^v3\./);
  const service = client.service('repository.RepoServerService');
  const repo = { repo: `file://${repository}` };
  assert.deepEqual(await service.listRefs({ repo }), { branches: ['main'] });
  const request = {
    repo,
    revision: 'main',
    appName: 'guestbook',
    applicationSource: { repoURL: repo.repo, path: '.' },
  };
  const { manifests = [], ...others } = await service.generateManifest(request);
  assert.equal(others.revision, revision);
  assert.deepEqual(
    manifests.map((text) => JSON.parse(text)),
    [manifest],
  );
  const archive = execFileSync('tar', ['-czf', '-', '-C', repository, 'map.json']);
  const checksum = createHash('sha256').update(archive).digest('hex');
  const local = await service.generateManifestWithFiles(
    streamOf<ManifestRequestWithFiles>(
      { request },
      { metadata: { checksum } },
      { chunk: { chunk: archive.subarray(0, 50) } },
      { chunk: { chunk: archive.subarray(50) } },
    ),
  );
  assert.deepEqual(local.manifests, manifests);
  await assert.rejects(service.resolveRevision({ repo, app: guestbook, ambiguousRevision: 'nothing' }), {
    status: Status.Unknown,
    description: "unable to resolve 'nothing' to a commit SHA: revision not found",
  });
  await assert.rejects(service.listRefs({ repo }, { signal: AbortSignal.abort() }), {
    status: Status.Canceled,
  });
});
