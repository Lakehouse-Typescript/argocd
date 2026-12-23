/** Starts the programs of Argo CD: those of the original, or ours. */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { type CacheOptions, openCache, type StoredAppState } from '../../../src/cache/index.ts';
import { KubeClient } from '../../../src/cluster/client.ts';
import { ApplicationController } from '../../../src/controller/controller.ts';
import { createLogger } from '../../../src/log.ts';
import { RepoServer } from '../../../src/repo/index.ts';
import { withRpcErrors } from '../../../src/rpc/index.ts';
import { Database } from '../../../src/settings/database.ts';
import { kubeObjectSource } from '../../../src/settings/kube-source.ts';
import { SettingsManager } from '../../../src/settings/manager.ts';
import { clusterConnection } from '../../cluster/support/k3s.ts';
import { DIRECTORY, NAMESPACE } from './world.ts';

/** Programs that run. */
export interface Programs {
  metricsPort: number;
  /** What the controller tells the API server. */
  appState: StoredAppState;
  close(): Promise<void>;
}

/** Programs that run as processes of their own. */
export interface SeparatePrograms extends Programs {
  /** The process ids. */
  ids: { repoServer: number; controller: number };
}

export const ORIGINAL = '/opt/oracle/bin/argocd';

const CACHE: CacheOptions = {
  keyPrefix: '',
  compression: 'gzip',
  defaultTtlMs: 0,
  appStateTtlMs: 0,
  connectionStateTtlMs: 0,
  treeShardSize: 0,
};

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  return typeof address === 'object' && address ? address.port : 0;
}

/** Waits until a program accepts connections. */
async function untilOpen(port: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const socket = connect(port, '127.0.0.1');
    const isOpen = await once(socket, 'connect').then(
      () => true,
      () => false,
    );
    socket.destroy();
    if (isOpen) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`nothing listens on port ${port}`);
}

/** Whose program to start. */
export type Kind = 'original' | 'ours';

const OUR_MAIN = join(import.meta.dirname, '../../../src/cli/main.ts');
const COMMANDS: Record<Kind, readonly [string, ...string[]]> = {
  original: [ORIGINAL],
  ours: [process.execPath, OUR_MAIN],
};

/** Starts Redis, a repo server and an application controller as separate programs, which can also be mixed. */
export async function startPrograms(
  kinds: { repoServer: Kind; controller: Kind },
  logLevel = 'debug',
): Promise<SeparatePrograms> {
  const [redisPort = 0, repoPort = 0, repoMetrics = 0, metricsPort = 0] = await Promise.all(
    [1, 2, 3, 4].map(freePort),
  );
  const home = join(DIRECTORY, 'original');
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const children: ChildProcess[] = [];
  const start = (
    name: string,
    [command, ...first]: readonly [string, ...string[]],
    args: string[],
  ): number => {
    const log = createWriteStream(join(DIRECTORY, `${name}.log`));
    const child = spawn(command, [...first, ...args], {
      cwd: home,
      env: {
        ...process.env,
        PATH: `/opt/oracle/bin:${process.env.PATH}`,
        ARGOCD_BINARY_NAME: name,
        HOME: home,
        TMPDIR: home,
        ARGOCD_GPG_ENABLED: 'false',
        ARGOCD_EXEC_TIMEOUT: '90s',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    children.push(child);
    return child.pid ?? 0;
  };
  const close = async (): Promise<void> => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null) continue;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await once(child, 'exit');
      clearTimeout(timer);
    }
  };
  start('redis', ['redis-server'], ['--port', String(redisPort), '--save', '', '--appendonly', 'no']);
  const redis = ['--redis', `127.0.0.1:${redisPort}`];
  const repoServer = start('argocd-repo-server', COMMANDS[kinds.repoServer], [
    ...redis,
    ...['--port', String(repoPort), '--metrics-port', String(repoMetrics)],
    ...['--disable-tls', '--client-ca-path', ''],
  ]);
  await Promise.all([untilOpen(redisPort), untilOpen(repoPort)]).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  const controller = start('argocd-application-controller', COMMANDS[kinds.controller], [
    ...redis,
    ...['--repo-server', `127.0.0.1:${repoPort}`, '--repo-server-plaintext'],
    ...['--metrics-port', String(metricsPort), '--namespace', NAMESPACE],
    ...['--kubeconfig', process.env.KUBECONFIG ?? '', '--loglevel', logLevel, '--logformat', 'text'],
  ]);
  const cache = await openCache({
    ...CACHE,
    redis: {
      address: `127.0.0.1:${redisPort}`,
      database: 0,
      sentinels: [],
      sentinelMaster: '',
      sentinelCredentials: {},
      maxRetries: 3,
    },
  });
  return {
    metricsPort,
    appState: cache.appState,
    ids: { repoServer, controller },
    close: async () => {
      await cache.close();
      await close();
    },
  };
}

/** Starts our repo server and application controller in this process, without Redis. */
export async function startInProcess(): Promise<Programs> {
  const log = createWriteStream(join(DIRECTORY, 'ours.log'));
  const logger = createLogger({ level: 'debug', write: (line) => log.write(`${line}\n`) });
  process.env.PATH = `/opt/oracle/bin:${process.env.PATH}`;
  const client = new KubeClient(clusterConnection());
  const settings = await SettingsManager.open(kubeObjectSource(client, NAMESPACE), { logger });
  const database = await Database.open(settings, {
    getServerVersion: async () => 'v1.37.4',
    logger,
  });
  const cache = await openCache(CACHE, { logger });
  const repoServer = await RepoServer.start({ logger });
  const controller = await ApplicationController.start({
    client,
    settings,
    database,
    repoService: withRpcErrors(repoServer),
    cache: cache.appState,
    metricsPort: 0,
    logger,
  });
  return {
    metricsPort: controller.metricsPort ?? 0,
    appState: cache.appState,
    close: async () => {
      await controller.close();
      await repoServer.close();
      await settings.close();
      await cache.close();
      client.close();
      log.end();
    },
  };
}
