/** An API server for one user in the process of the command line client: for `--core` and `admin dashboard`. */
import { connect, type Socket } from 'node:net';
import { MemoryCache, RedisCache, RedisClient, StoredAppState } from '../cache/index.ts';
import { parseCompression } from '../cache/redis-cache.ts';
import type { LocalServer, LocalServerOptions, StartServer } from '../cli/headless.ts';
import { ServiceForward } from '../cli/port-forward.ts';
import { KubeClient, type ResourceType } from '../cluster/client.ts';
import { connectFromOutside } from '../cluster/config.ts';
import { Discovery } from '../cluster/discovery.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { isObject } from '../json/index.ts';
import { connectRepoServer } from '../repo/remote.ts';
import { Resources } from '../resources.ts';
import { ApiServer } from '../server/api-server.ts';
import { ClusterClients } from '../server/cluster-clients.ts';
import { applicationParts } from '../server/parts.ts';
import { Database } from '../settings/database.ts';
import { kubeObjectSource } from '../settings/kube-source.ts';
import { SettingsManager } from '../settings/manager.ts';
import { userAgent } from '../version.ts';
import { uiDirectory } from './assets.ts';

const REDIS_PORT = 6379;
const REPO_SERVER_PORT = 8081;
const REPO_SERVER_TIMEOUT_MS = 60_000;
const REDIS_SECRET = { name: 'argocd-redis', key: 'auth' };
const NAME_LABEL = 'app.kubernetes.io/name';
const REPO_SERVER_SELECTOR = 'app.kubernetes.io/component=repo-server';

const SECRETS: ResourceType = { group: '', version: 'v1', name: 'secrets', namespaced: true };
const SERVICES: ResourceType = { group: '', version: 'v1', name: 'services', namespaced: true };

/**
 * Starts the server. It has no logins, since the user has all rights of the kubeconfig. Redis and the repo server are
 * those of the cluster; the ports of their pods are forwarded when they are needed for the first time.
 */
export const startLocalServer: StartServer = async (options) => {
  const resources = new Resources();
  try {
    return await start(options, resources);
  } catch (error) {
    await resources[Symbol.asyncDispose]();
    throw error;
  }
};

async function start(options: LocalServerOptions, resources: Resources): Promise<LocalServer> {
  const { connection, namespace, names, logger, signal, address, port } = options;
  const clientOptions = { userAgent: userAgent('argocd'), logger };
  const kube = resources.use(new KubeClient(connection, clientOptions));
  const settings = resources.use(
    await SettingsManager.open(kubeObjectSource(kube, namespace), { logger, signal }),
  );
  const discovery = new Discovery(kube, logger);
  const database = await Database.open(settings, {
    getServerVersion: async (stop) => (await discovery.serverVersion(stop)).gitVersion,
    logger,
    signal,
  });

  const access = { client: kube, connection, namespace };
  const redisForward = resources.use(
    new ServiceForward(
      access,
      async () => ({ names: [names.redisHaProxy, names.redis], port: REDIS_PORT }),
      signal,
    ),
  );
  const repoServerForward = resources.use(
    new ServiceForward(
      access,
      async () => {
        const { items } = await kube.list(SERVICES, {
          namespace,
          labelSelector: REPO_SERVER_SELECTOR,
          signal,
        });
        const name = items[0]?.metadata?.labels?.[NAME_LABEL] || names.repoServer;
        return { names: [name], port: REPO_SERVER_PORT };
      },
      signal,
    ),
  );

  const redis = resources.use(
    new RedisClient({
      address: () => redisForward.address(),
      password: await redisPassword(kube, options),
      logger,
    }),
  );
  const hour = 3_600_000;
  const appState = new StoredAppState({
    cache: new RedisCache(redis, { compression: parseCompression(options.redisCompression) }),
    pubSub: redis,
    appStateTtlMs: hour,
    connectionStateTtlMs: hour,
    treeShardSize: 0,
  });
  const repoService = resources.use(
    connectRepoServer({
      address: names.repoServer,
      connect: async (stop) => connectTo(await repoServerForward.address(), stop),
      tls: { rejectUnauthorized: false },
      timeoutMs: REPO_SERVER_TIMEOUT_MS,
    }),
  );
  const clusters = resources.use(
    new ClusterClients({
      connect: connectFromOutside(connection),
      client: clientOptions,
      logger,
    }),
  );
  const server = resources.use(
    await ApiServer.start({
      kube,
      settings,
      database,
      // Logins and their state only matter to this process.
      cache: { client: new MemoryCache(), appState, redis: undefined },
      repoService,
      clusters,
      logger,
      host: address,
      port,
      metricsPort: false,
      insecure: true,
      disableAuth: true,
      gzip: false,
      uiAssets: uiDirectory(),
      // The directories of the original's image. Elsewhere, any user of the machine could put scripts into the second one.
      staticAssets: '',
      extensionsDirectory: '',
      parts: applicationParts({ logger }),
    }),
  );
  const host = address.includes(':') ? `[${address}]` : address;
  return {
    address: `${host}:${server.port}`,
    [Symbol.asyncDispose]: () => resources[Symbol.asyncDispose](),
  };
}

/** The password that the installation has made for its Redis. */
async function redisPassword(
  kube: KubeClient,
  { namespace, logger, signal }: LocalServerOptions,
): Promise<string> {
  const { name, key } = REDIS_SECRET;
  try {
    const { data } = await kube.get(SECRETS, name, { namespace, signal });
    const password = isObject(data) ? data[key] : undefined;
    if (typeof password !== 'string')
      throw new ArgoError('NOT_FOUND', `secret ${namespace}/${name} does not contain key ${key}`);
    return Buffer.from(password, 'base64').toString();
  } catch (error) {
    const reason = errorMessage(error);
    logger.warn(`Failed to fetch & set redis password for namespace ${namespace}: ${reason}`);
    return '';
  }
}

/** Connects to `host:port`. */
function connectTo(address: string, signal: AbortSignal): Promise<Socket> {
  const { hostname, port } = new URL(`tcp://${address}`);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port), signal });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}
