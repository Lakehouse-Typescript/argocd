/** Argo CD in one process. */
import { randomUUID } from 'node:crypto';
import {
  ApplicationSetController,
  type ApplicationSetControllerOptions,
  WebhookHandler,
} from './applicationset/index.ts';
import { throwIfAborted } from './async.ts';
import { signToken } from './auth/jwt.ts';
import { openCache } from './cache/index.ts';
import { ArgoCdClient } from './client.ts';
import { hasReason } from './cluster/api-error.ts';
import { KubeClient, type ResourceType } from './cluster/client.ts';
import { type ClusterConnection, connectFromOutside, inClusterConnection } from './cluster/config.ts';
import { Discovery } from './cluster/discovery.ts';
import { loadKubeconfig, selectConnection } from './cluster/kubeconfig.ts';
import { CommitServer } from './commit/server.ts';
import { ApplicationController, type ControllerTuning } from './controller/controller.ts';
import { ArgoError, isArgoError } from './errors.ts';
import type { Environment } from './git/env.ts';
import { runCommand } from './git/exec.ts';
import { isGpgEnabled } from './git/gpg.ts';
import { install } from './install/install.ts';
import { SettingsFiles } from './install/settings-files.ts';
import { getNumber, getObject, getString } from './json/index.ts';
import { nameOf } from './kube/types.ts';
import { type Logger, silentLogger } from './log.ts';
import { NotificationsController, notificationsOptionsFromEnv } from './notifications/index.ts';
import { uiDirectory } from './programs/assets.ts';
import { RepoServer } from './repo/server.ts';
import { repoServerOptionsFromEnv } from './repo/server-options.ts';
import { Resources } from './resources.ts';
import { withRpcErrors } from './rpc/index.ts';
import { ApiServer, type ApiServerOptions } from './server/api-server.ts';
import { ClusterClients } from './server/cluster-clients.ts';
import { applicationParts } from './server/parts.ts';
import { CONFIG_MAPS, PROJECTS, SECRETS } from './server/resource-types.ts';
import { Database } from './settings/database.ts';
import { kubeObjectSource } from './settings/kube-source.ts';
import { SettingsManager } from './settings/manager.ts';
import { userAgent } from './version.ts';

/** Options of {@link ArgoCd.start}. */
export interface ArgoCdOptions {
  /**
   * The kubeconfig of the cluster with the settings and applications of Argo CD. By default the files in `KUBECONFIG`, or
   * `~/.kube/config`, or in a pod its service account.
   */
  readonly kubeconfig?: string;
  /** The context in the kubeconfig; the current one by default. */
  readonly context?: string;
  /** The cluster, in place of a kubeconfig. */
  readonly connection?: ClusterConnection;
  /** The namespace of Argo CD; `argocd` by default. */
  readonly namespace?: string;
  /** Other namespaces that may have applications and ApplicationSets; patterns such as `team-*` are allowed. */
  readonly applicationNamespaces?: readonly string[];
  /**
   * Create what is missing in the cluster first: the kinds `Application`, `ApplicationSet` and `AppProject`, the
   * namespace, and ConfigMaps with the default settings. False by default; then {@link ArgoCd.start} fails if something
   * is missing.
   */
  readonly install?: boolean;

  /** Address for the user interface and the API; `127.0.0.1` by default. */
  readonly host?: string;
  /** Port for the user interface and the API, 0 for any free one; 8080 by default. */
  readonly port?: number;
  /**
   * Encrypt connections with the certificate from the secret `argocd-server-tls` or `argocd-secret`; one is made if there
   * is none. By default only connections within this machine are not encrypted.
   */
  readonly tls?: boolean;
  /** Let everybody do everything without a login; false by default. */
  readonly disableAuth?: boolean;

  /** Settings of the controller that compares and syncs applications, or `false` to run without it. */
  readonly controller?: ControllerTuning | false;
  /** Settings of the controller for ApplicationSets, or `false` to run without it. */
  readonly applicationSets?: ApplicationSetSettings | false;
  /** Send notifications; true by default. Nothing is sent before a trigger is configured. */
  readonly notifications?: boolean;
  /** Render applications that have a `sourceHydrator` into branches; false by default. */
  readonly hydrator?: boolean;
  /** Port for the metrics of the controller; none by default. */
  readonly metricsPort?: number;

  /**
   * Environment variables with rare settings, by the names of the original such as `ARGOCD_GIT_ATTEMPTS_COUNT`; those of
   * this process by default.
   */
  readonly env?: Environment;
  /** Gets the log; nothing is logged by default. */
  readonly logger?: Logger;
  /** Stops the start, which then throws ABORTED. Later, use {@link ArgoCd.close}. */
  readonly signal?: AbortSignal;
}

/** Settings of the controller for ApplicationSets. */
export type ApplicationSetSettings = Pick<
  ApplicationSetControllerOptions,
  | 'policy'
  | 'allowPolicyOverride'
  | 'dryRun'
  | 'progressiveSyncs'
  | 'preservedAnnotations'
  | 'preservedLabels'
  | 'requeueAfterMs'
  | 'scm'
>;

const DEFAULT_PORT = 8080;
const ADMIN_PASSWORD_SECRET = 'argocd-initial-admin-secret';
/** Tokens of {@link ArgoCd.client} are made anew for each call. */
const TOKEN_SECONDS = 5 * 60;

const apps = (name: string): ResourceType => ({ group: 'apps', version: 'v1', name, namespaced: true });

/** What the methods of {@link ArgoCd} work with. */
interface Parts {
  readonly kube: KubeClient;
  readonly settings: SettingsManager;
  readonly server: ApiServer;
  readonly controller: ApplicationController | undefined;
  readonly url: string;
  /** Where the clients of this process connect to. */
  readonly address: string;
}

/**
 * All of Argo CD in one process: the API with the user interface, the repo server, and the controllers for applications,
 * ApplicationSets and notifications. It needs no Redis and no pods. Settings, applications and projects are objects in
 * the cluster, as with the original, so both can take over from each other.
 *
 * Git has to be installed, and Helm and Kustomize for the sources that need them. Signatures of commits are checked with
 * GnuPG.
 *
 * @example
 * ```ts
 * const argocd = await ArgoCd.start({ install: true });
 * console.log(argocd.url, 'admin', await argocd.initialPassword());
 *
 * const client = argocd.client();
 * await client.applications.create({
 *   application: {
 *     metadata: { name: 'guestbook' },
 *     spec: {
 *       project: 'default',
 *       source: { repoURL: 'https://github.com/argoproj/argocd-example-apps', path: 'guestbook', targetRevision: 'HEAD' },
 *       destination: { server: 'https://kubernetes.default.svc', namespace: 'default' },
 *       syncPolicy: { automated: {} },
 *     },
 *   },
 * });
 * await client.waitForApplication('guestbook');
 *
 * await argocd.close();
 * ```
 */
export class ArgoCd implements AsyncDisposable {
  readonly #resources: Resources;
  readonly #parts: Parts;
  #closed: Promise<void> | undefined;

  private constructor(resources: Resources, parts: Parts) {
    this.#resources = resources;
    this.#parts = parts;
  }

  /**
   * Starts all parts. They work when this resolves.
   *
   * It throws an {@link ArgoError}: `CONFIG_INVALID` without a usable kubeconfig, `UNAVAILABLE` when the cluster does not
   * answer, and `FAILED_PRECONDITION` when the cluster has no installation or when another controller works on it.
   */
  static async start(options: ArgoCdOptions = {}): Promise<ArgoCd> {
    const { signal } = options;
    throwIfAborted(signal);
    const resources = new Resources();
    // The parts would also stop when a signal is aborted later, one here and one there.
    const starting = new AbortController();
    const stop = (): void => starting.abort(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return new ArgoCd(resources, await startParts(options, resources, starting.signal));
    } catch (error) {
      await resources[Symbol.asyncDispose]().catch(() => undefined);
      throwIfAborted(signal);
      throw error;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  /** Address of the user interface and the API, such as `http://127.0.0.1:8080`. */
  get url(): string {
    return this.#parts.url;
  }

  /** The port that the user interface and the API listen on. */
  get port(): number {
    return this.#parts.server.port;
  }

  /** The port with the metrics of the controller, when there is one. */
  get metricsPort(): number | undefined {
    return this.#parts.controller?.metricsPort;
  }

  /**
   * A client for the API that may do everything the account `admin` may. Close it when it is no longer needed; it ends
   * with {@link close}, too.
   */
  client(): ArgoCdClient {
    const { settings, address } = this.#parts;
    return this.#resources.use(
      new ArgoCdClient({
        server: address,
        token: () => {
          const issuedAt = Math.floor(Date.now() / 1000);
          const claims = { subject: 'admin:login', issuedAt, expiresAt: issuedAt + TOKEN_SECONDS };
          return signToken({ ...claims, id: randomUUID() }, settings.getSettings().serverSignature);
        },
        // The connection does not leave this process.
        tls: { rejectUnauthorized: false },
      }),
    );
  }

  /** The password that was made for the account `admin`, or `undefined` when its secret was deleted. */
  async initialPassword(): Promise<string | undefined> {
    const { kube, settings } = this.#parts;
    try {
      const secret = await kube.get(SECRETS, ADMIN_PASSWORD_SECRET, { namespace: settings.getNamespace() });
      const password = getString(getObject(secret, 'data'), 'password');
      return password === '' ? undefined : Buffer.from(password, 'base64').toString();
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) return undefined;
      throw error;
    }
  }

  /** Stops all parts. Objects in the cluster stay. A sync that is running goes on after the next start. */
  close(): Promise<void> {
    this.#closed ??= this.#resources[Symbol.asyncDispose]();
    return this.#closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

async function startParts(options: ArgoCdOptions, resources: Resources, signal: AbortSignal): Promise<Parts> {
  const {
    namespace = 'argocd',
    applicationNamespaces = [],
    host = '127.0.0.1',
    env = process.env,
    logger = silentLogger,
    controller: tuning = {},
  } = options;
  const isEncrypted = options.tls ?? !isLoopback(host);
  const connection = connectionOf(options, env);
  const kube = resources.use(new KubeClient(connection, { userAgent: userAgent('argocd'), logger }));
  if (options.install) await install(kube, { namespace, logger, signal });
  else await checkInstallation(kube, namespace, signal);
  if (tuning !== false) await checkNoOther(kube, namespace, signal);

  const settings = resources.use(
    await SettingsManager.open(kubeObjectSource(kube, namespace), { logger, signal }),
  );
  const discovery = new Discovery(kube, logger);
  const database = await Database.open(settings, {
    getServerVersion: async (stop) => (await discovery.serverVersion(stop)).gitVersion,
    logger,
    signal,
  });
  const files = resources.use(await SettingsFiles.open(settings.store, logger));
  const cache = resources.use(await openCache(MEMORY_CACHE, { logger }));
  const { gpg: _gpg, ...repoOptions } = repoServerOptionsFromEnv(env);
  const repoServer = resources.use(
    await RepoServer.start({
      ...repoOptions,
      cache: cache.client,
      trust: files.trust,
      ...((await hasGpg(env, logger)) && { gpg: files.gpg }),
      logger,
    }),
  );
  const repoService = withRpcErrors(repoServer);
  const commitServer = options.hydrator
    ? resources.use(await CommitServer.start({ trust: files.trust, env, logger }))
    : undefined;
  const connect = connectFromOutside(connection);

  let webhooks: WebhookHandler | undefined;
  const parts = applicationParts({ repoServerCache: cache, env, logger });
  const serverOptions: ApiServerOptions = {
    kube,
    settings,
    database,
    cache,
    repoService,
    clusters: resources.use(new ClusterClients({ connect, logger })),
    parts: async (tools) => {
      const { services, handlers, close } = await parts(tools);
      return {
        services,
        handlers: {
          ...handlers,
          // The original has a service of its own for this.
          '/api/applicationset/webhook': (request, response) => {
            if (webhooks) webhooks.handle(request, response);
            else response.writeHead(503).end();
          },
        },
        close,
      };
    },
    logger,
    env,
    host,
    port: options.port ?? DEFAULT_PORT,
    metricsPort: false,
    insecure: !isEncrypted,
    disableAuth: options.disableAuth ?? false,
    uiAssets: uiDirectory(),
    // The directories of the original's image. Elsewhere, any user of the machine could put scripts into the second one.
    staticAssets: '',
    extensionsDirectory: '',
    applicationNamespaces,
    hydratorEnabled: options.hydrator ?? false,
  };
  const server = resources.use(await ApiServer.start(serverOptions));
  throwIfAborted(signal);

  const controller =
    tuning === false
      ? undefined
      : resources.use(
          await ApplicationController.start({
            client: kube,
            settings,
            database,
            repoService,
            commitService: commitServer && withRpcErrors(commitServer),
            cache: cache.appState,
            applicationNamespaces,
            tuning,
            connect,
            ...(options.metricsPort !== undefined && { metricsPort: options.metricsPort }),
            logger,
          }),
        );
  if (options.applicationSets !== false) {
    const applicationSets = resources.use(
      await ApplicationSetController.start(
        {
          ...options.applicationSets,
          kube,
          settings,
          repositories: repoService,
          namespaces: applicationNamespaces,
          env,
          logger,
        },
        signal,
      ),
    );
    webhooks = resources.use(new WebhookHandler({ controller: applicationSets, settings, logger }));
  }
  if (options.notifications !== false)
    resources.use(
      await NotificationsController.start(
        {
          ...notificationsOptionsFromEnv(env, logger),
          kube,
          namespace,
          repoServer: repoService,
          settings,
          database,
          applicationNamespaces,
          logger,
        },
        signal,
      ),
    );
  const urlFor = (name: string): string =>
    `http${isEncrypted ? 's' : ''}://${name.includes(':') ? `[${name}]` : name}:${server.port}`;
  const isEverywhere = host === '0.0.0.0' || host === '::';
  return {
    kube,
    settings,
    server,
    controller,
    url: urlFor(isEverywhere ? 'localhost' : host),
    address: urlFor(isEverywhere ? '127.0.0.1' : host),
  };
}

/** Everything stays in the memory of this process, with the lifetimes of the original. */
const MEMORY_CACHE = {
  keyPrefix: '',
  compression: 'none',
  defaultTtlMs: 0,
  appStateTtlMs: 0,
  connectionStateTtlMs: 0,
  treeShardSize: 0,
} as const;

const isLoopback = (host: string): boolean => /^(localhost|127(\.\d+){3}|::1)$/.test(host);

function connectionOf(options: ArgoCdOptions, env: Environment): ClusterConnection {
  if (options.connection) return options.connection;
  const { kubeconfig: path = '', context = '' } = options;
  const kubeconfig = loadKubeconfig({ path, env });
  const isInPod = (env['KUBERNETES_SERVICE_HOST'] ?? '') !== '';
  if (kubeconfig.clusters.size === 0 && path === '' && context === '' && isInPod)
    return inClusterConnection({ env });
  return selectConnection(kubeconfig, { context });
}

/** Throws when something is missing that {@link install} creates. */
async function checkInstallation(kube: KubeClient, namespace: string, signal: AbortSignal): Promise<void> {
  const missing = (what: string, cause: unknown): ArgoError =>
    new ArgoError(
      'FAILED_PRECONDITION',
      `Argo CD is not installed in namespace ${namespace}: ${what} is missing. Start with the option "install" to create it.`,
      { cause },
    );
  await kube.list(PROJECTS, { namespace, limit: 1, signal }).catch((error: unknown) => {
    throw isArgoError(error, 'NOT_FOUND') ? missing('the kind AppProject', error) : error;
  });
  for (const [type, name] of [
    [CONFIG_MAPS, 'argocd-cm'],
    [SECRETS, 'argocd-secret'],
  ] as const)
    await kube.get(type, name, { namespace, signal }).catch((error: unknown) => {
      throw isArgoError(error, 'NOT_FOUND') ? missing(name, error) : error;
    });
}

/** Throws when a controller runs in the cluster: two of them would sync the same applications. */
async function checkNoOther(kube: KubeClient, namespace: string, signal: AbortSignal): Promise<void> {
  const selection = {
    namespace,
    labelSelector: 'app.kubernetes.io/part-of=argocd,app.kubernetes.io/component=application-controller',
    signal,
  };
  for (const kind of ['statefulsets', 'deployments']) {
    const { items } = await kube.list(apps(kind), selection).catch((error: unknown) => {
      // Argo CD works without the right to read them.
      if (hasReason(error, 'Forbidden')) return { items: [] };
      throw error;
    });
    const running = items.find((item) => (getNumber(getObject(item, 'spec'), 'replicas') ?? 1) > 0);
    if (running)
      throw new ArgoError(
        'FAILED_PRECONDITION',
        `the controller ${nameOf(running)} already runs in namespace ${namespace}. Scale it to 0, or start with "controller: false".`,
      );
  }
}

/** Without GnuPG, applications that need signed commits are not synced. */
async function hasGpg(env: Environment, logger: Logger): Promise<boolean> {
  if (!isGpgEnabled(env)) return false;
  try {
    await runCommand('gpg', ['--version'], { env });
    return true;
  } catch {
    logger.warn('gpg is not installed, so signatures of commits cannot be checked');
    return false;
  }
}
