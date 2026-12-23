/** The API server of Argo CD: gRPC, REST and the web user interface on one port. */
import { constants } from 'node:fs';
import { access as accessFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TlsOptions } from 'node:tls';
import { sleep } from '../async.ts';
import { Authenticator, type Claims, createLoginLimiter, type DexConnection } from '../auth/index.ts';
import { createBadgeHandler } from '../badge/index.ts';
import type { OpenCache } from '../cache/index.ts';
import type { KubeClient } from '../cluster/client.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { type Logger, silentLogger } from '../log.ts';
import { MetricsServer } from '../metrics/server.ts';
import type { RepoService } from '../repo/types.ts';
import { orAborted } from '../rpc/call.ts';
import {
  apiHandlers,
  Dispatcher,
  HealthService,
  type HttpHandler,
  type Interceptor,
  logCalls,
  logRequests,
  RpcError,
  RpcServer,
  reflectionMethods,
  requireClient,
  respondText,
  type ServiceImplementations,
  Status,
  tokenCookies,
  unescapeUrls,
} from '../rpc/index.ts';
import {
  type Database,
  initializeSettings,
  type KeyPair,
  type ServerSettings,
  type SettingsManager,
} from '../settings/index.ts';
import { ARGO_CD_VERSION } from '../version.ts';
import { AccountServer } from './account.ts';
import { authenticateCalls } from './authentication.ts';
import { CertificateServer } from './certificate.ts';
import { ClusterServer } from './cluster.ts';
import { ClusterClients, type ServerContext } from './context.ts';
import { goStatusCodes } from './errors.ts';
import { GpgKeyServer } from './gpg-key.ts';
import { createExtensionScriptHandler } from './http/extension-script.ts';
import { openFile, sendFile } from './http/files.ts';
import { createLogoutHandler } from './http/logout.ts';
import { createStaticFilesHandler } from './http/static-files.ts';
import { swaggerHandlers } from './http/swagger.ts';
import { ServerMetrics } from './metrics.ts';
import { NotificationServer } from './notification.ts';
import { type OpenContext, openContext } from './open-context.ts';
import { ProjectServer } from './project.ts';
import { RepoCredsServer } from './repo-creds.ts';
import { RepositoryServer } from './repository.ts';
import { SessionServer } from './session.ts';
import { SettingsServer } from './settings.ts';
import type { SingleSignOn } from './single-sign-on.ts';
import { VersionServer } from './version.ts';

/** Versions and ciphers of TLS, as Node names them. */
export type ApiServerTls = Pick<TlsOptions, 'minVersion' | 'maxVersion' | 'ciphers'>;

/** Handles a request of the user interface. `claims` are those of the user, `undefined` with `disableAuth`. */
export type SessionHandler = (
  request: Parameters<HttpHandler>[0],
  response: ServerResponse,
  claims: Claims | undefined,
) => void | Promise<void>;

/** What {@link ApiServerOptions.parts} can use. */
export interface PartsTools {
  readonly context: ServerContext;
  readonly metrics: ServerMetrics;
  /** Aborted when the server begins to close. What does not end by itself, such as a terminal, has to end then. */
  readonly closing: AbortSignal;
  /** Only lets requests through that have the session cookie of the user interface. */
  withSession(handler: SessionHandler): HttpHandler;
}

/** Parts of the server that are not made here. */
export interface ServerParts {
  readonly services?: ServiceImplementations;
  /** By path, such as `/api/webhook`, `/terminal` and `/extensions/`. A path that ends in `/` stands for a folder. */
  readonly handlers?: Readonly<Record<string, HttpHandler>>;
  /** Called after the last request has been answered. */
  close?(): Promise<void> | void;
}

/** Options of {@link ApiServer}. */
export interface ApiServerOptions {
  /** For the cluster that Argo CD runs in. The caller closes it, like everything else that it passes. */
  readonly kube: KubeClient;
  readonly settings: SettingsManager;
  readonly database: Database;
  readonly cache: Pick<OpenCache, 'client' | 'appState' | 'redis'>;
  readonly repoService: RepoService;
  /** Pass the one that the clients for Redis and Kubernetes have. */
  readonly metrics?: ServerMetrics;
  /** Connections to the clusters of applications; by default from their configuration. */
  readonly clusters?: ClusterClients;
  /** Adds the services for applications and other parts. */
  readonly parts?: (tools: PartsTools) => ServerParts | Promise<ServerParts>;
  readonly logger?: Logger;
  /** For the rare settings that have no option: limits for logins and cookies. */
  readonly env?: Environment;

  /** Address to listen on; `0.0.0.0` by default. */
  readonly host?: string;
  /** Port to listen on, 0 for any free one; 8080 by default. */
  readonly port?: number;
  /** Address for metrics; that of the server by default. */
  readonly metricsHost?: string;
  /** Port for metrics; 8083 by default, and `false` for no metrics. */
  readonly metricsPort?: number | false;

  /** Do not use TLS. */
  readonly insecure?: boolean;
  readonly tls?: ApiServerTls;
  /** Path that a proxy adds in front of the user interface; `/` by default. */
  readonly baseHref?: string;
  /** Path below which the server answers. It replaces `baseHref`. */
  readonly rootPath?: string;
  /** Everybody may do everything. */
  readonly disableAuth?: boolean;
  /** Content types that requests may have; by default only `application/json`. An empty list allows all. */
  readonly contentTypes?: readonly string[];
  /** Compress responses; true by default. */
  readonly gzip?: boolean;
  /** `X-Frame-Options`; `sameorigin` by default, and none if empty. */
  readonly frameOptions?: string;
  /** `Content-Security-Policy`; `frame-ancestors 'self';` by default, and none if empty. */
  readonly contentSecurityPolicy?: string;
  /** The directory with the user interface. */
  readonly uiAssets?: string;
  /** A directory with files that the user interface does not have; `/shared/app` by default, and none if empty. */
  readonly staticAssets?: string;
  /** Where the scripts of extensions are; `/tmp/extensions` by default, and none if empty. */
  readonly extensionsDirectory?: string;
  /** The command line program for downloads. */
  readonly cliPath?: string;
  /** Serve the description of the REST API; true by default. */
  readonly swaggerUi?: boolean;

  /** Patterns of namespaces that may have applications, beside that of Argo CD. */
  readonly applicationNamespaces?: readonly string[];
  readonly hydratorEnabled?: boolean;
  /** Allow syncs that replace objects; true by default. */
  readonly syncWithReplaceAllowed?: boolean;
  /** Reasons of the Kubernetes events to create; `all` by default. */
  readonly enabledEvents?: readonly string[];
  /** The bundled Dex; without it, `dex.config` has no effect. */
  readonly dex?: DexConnection;
  /** Longest time to wait for running requests at the end; 20 s by default. */
  readonly shutdownGraceMs?: number;
}

const DEFAULTS = {
  host: '0.0.0.0',
  port: 8080,
  metricsPort: 8083,
  insecure: false,
  tls: {},
  baseHref: '/',
  rootPath: '',
  disableAuth: false,
  contentTypes: ['application/json'],
  gzip: true,
  frameOptions: 'sameorigin',
  contentSecurityPolicy: "frame-ancestors 'self';",
  staticAssets: '/shared/app',
  extensionsDirectory: '/tmp/extensions',
  swaggerUi: true,
  applicationNamespaces: [],
  hydratorEnabled: false,
  syncWithReplaceAllowed: true,
  enabledEvents: ['all'],
  shutdownGraceMs: 20_000,
} as const satisfies Partial<ApiServerOptions>;

/** The options with everything filled in that has a default. */
type CompleteOptions = ApiServerOptions &
  Required<Pick<ApiServerOptions, keyof typeof DEFAULTS | 'logger' | 'metrics' | 'clusters'>>;

/** Older clients do not understand the answers. */
const CLIENT_CONSTRAINT = '>= 1.4.0';

/** The port may still be in use by the process before this one. */
const LISTEN_ATTEMPTS = 5;
const LISTEN_DELAY = 500;

async function listen<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= LISTEN_ATTEMPTS) throw error;
      await sleep(LISTEN_DELAY);
    }
  }
}

/** Ends the streams of the server when it closes, as they have no end of their own. */
const endStreams =
  (closing: AbortSignal): Interceptor =>
  (call, next) =>
    call.method.isServerStream ? orAborted(closing, next()) : next();

/** A running API server. */
export class ApiServer implements AsyncDisposable {
  readonly #options: CompleteOptions;
  readonly #closing = new AbortController();
  /** What to end, from the last to the first. */
  readonly #cleanups: (() => Promise<void> | void)[] = [];
  readonly #health = new HealthService();
  #isReady = false;
  #address: AddressInfo | undefined;
  #metricsPort: number | undefined;
  #closed: Promise<void> | undefined;

  private constructor(options: CompleteOptions) {
    this.#options = options;
  }

  /** Starts a server. It answers requests when this resolves. */
  static async start(options: ApiServerOptions): Promise<ApiServer> {
    const { logger = silentLogger, metrics = new ServerMetrics(), rootPath = '' } = options;
    const clusters = options.clusters ?? new ClusterClients({ client: { metrics: metrics.clients }, logger });
    const server = new ApiServer({
      ...DEFAULTS,
      ...options,
      ...(rootPath !== '' && { baseHref: rootPath }),
      logger,
      metrics,
      clusters,
    });
    if (options.clusters === undefined) server.#cleanups.push(() => clusters.close());
    try {
      await server.#start();
    } catch (error) {
      await server.close();
      throw error;
    }
    return server;
  }

  /** The port for all requests. */
  get port(): number {
    return this.#address?.port ?? 0;
  }

  /** The port with metrics, when there is one. */
  get metricsPort(): number | undefined {
    return this.#metricsPort;
  }

  /** Takes no new requests, waits for the running ones for a while and ends streams. */
  close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #close(): Promise<void> {
    this.#health.set('', 'NOT_SERVING');
    this.#closing.abort(new RpcError(Status.Unavailable, 'the server is shutting down'));
    for (const cleanup of this.#cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        this.#options.logger.error(`Failed to end a part of the server: ${errorMessage(error)}`);
      }
    }
  }

  async #start(): Promise<void> {
    const { settings, logger, insecure, host, port, contentTypes, applicationNamespaces } = this.#options;
    if (contentTypes.length === 0)
      logger.warn(
        'Content-Type enforcement is disabled, which may make your API vulnerable to CSRF attacks',
        { security: 3, CWE: 352 },
      );
    const initial = await initializeSettings(settings, { insecure, logger, signal: this.#closing.signal });
    const open = await openContext(this.#options);
    this.#cleanups.push(async () => await open[Symbol.asyncDispose]());

    const { dispatcher, handlers } = await this.#createParts(open);
    const certificate = insecure ? undefined : initial.certificate;
    const { http, redirect } = apiHandlers({
      ...this.#options,
      dispatcher,
      handlers,
      checkHealth: () => this.#checkHealth(),
      onResponse: tokenCookies({ baseHref: this.#options.baseHref, isSecure: !insecure }),
    });
    const server = new RpcServer({
      dispatcher,
      http,
      logger,
      ...(certificate && { tls: this.#tlsOptions(certificate), redirect }),
    });
    this.#cleanups.push(() => server.close(this.#options.shutdownGraceMs));
    if (certificate) this.#cleanups.push(this.#followCertificate(server, certificate));
    const address = await listen(() => server.listen({ host, port }));
    if (typeof address !== 'string') this.#address = address;
    await this.#startMetrics();

    const sso = initial.isSsoConfigured;
    const namespace = settings.getNamespace();
    logger.info(
      `argocd v${ARGO_CD_VERSION} serving on port ${this.port} (url: ${initial.url}, tls: ${certificate !== undefined}, namespace: ${namespace}, sso: ${sso})`,
    );
    const patterns = [namespace, ...applicationNamespaces].join(', ');
    logger.info(`Enabled application namespace patterns: ${patterns}`);
    this.#isReady = true;
  }

  async #startMetrics(): Promise<void> {
    const { host, metricsHost = host, metricsPort, metrics, logger } = this.#options;
    if (metricsPort === false) return;
    const server = await listen(() =>
      MetricsServer.start({ registry: metrics.registry, host: metricsHost, port: metricsPort, logger }),
    );
    this.#cleanups.push(() => server.close());
    this.#metricsPort = server.port;
  }

  #checkHealth(): void {
    if (this.#closing.signal.aborted)
      throw new ArgoError('UNAVAILABLE', 'API Server is terminating and unable to serve requests');
    if (!this.#isReady)
      throw new ArgoError(
        'UNAVAILABLE',
        "API Server is not available: it either hasn't started or is restarting",
      );
  }

  #tlsOptions({ certificate, privateKey }: KeyPair): TlsOptions {
    return { minVersion: 'TLSv1.2', ...this.#options.tls, cert: certificate, key: privateKey };
  }

  /** New connections get the new certificate as soon as the secret has it. */
  #followCertificate(server: RpcServer, initial: KeyPair): () => void {
    const { settings, logger } = this.#options;
    let current = initial;
    return settings.subscribe(({ certificate }: ServerSettings) => {
      if (certificate === undefined) return;
      if (certificate.certificate === current.certificate && certificate.privateKey === current.privateKey)
        return;
      try {
        server.setCertificate(this.#tlsOptions(certificate));
        current = certificate;
        logger.info('tls certificate modified. reloading certificate');
      } catch (error) {
        logger.error(`Failed to use the new TLS certificate: ${errorMessage(error)}`);
      }
    });
  }

  async #createParts({ context, sso }: OpenContext): Promise<{
    dispatcher: Dispatcher;
    handlers: Record<string, HttpHandler>;
  }> {
    const { settings, disableAuth, metrics, logger, parts } = this.#options;
    const authenticator = new Authenticator({
      sessions: context.sessions,
      getSso: sso.getClient,
      isAnonymousAllowed: () => settings.getSettings().anonymousUserEnabled,
      logger,
    });
    const withSession = (handler: SessionHandler): HttpHandler =>
      disableAuth
        ? (request, response) => handler(request, response, undefined)
        : async (request, response) => {
            const claims = await authenticator.authenticateCookie(request, response);
            if (claims !== undefined) await handler(request, response, claims);
          };
    const others = (await parts?.({ context, metrics, closing: this.#closing.signal, withSession })) ?? {};
    if (others.close !== undefined) this.#cleanups.push(() => others.close?.());
    return {
      dispatcher: this.#createDispatcher(context, authenticator, others.services ?? {}),
      handlers: { ...(await this.#createHandlers(context, sso)), ...others.handlers },
    };
  }

  #createDispatcher(
    context: ServerContext,
    authenticator: Authenticator,
    others: ServiceImplementations,
  ): Dispatcher {
    const { disableAuth, hydratorEnabled, metrics, logger, env } = this.#options;
    const dispatcher = new Dispatcher({
      services: metrics.calls.observe({
        'account.AccountService': new AccountServer(context),
        'certificate.CertificateService': new CertificateServer(context),
        'cluster.ClusterService': new ClusterServer(context),
        'cluster.SettingsService': new SettingsServer(context, this.#options),
        'gpgkey.GPGKeyService': new GpgKeyServer(context),
        'notification.NotificationService': new NotificationServer(context),
        'project.ProjectService': new ProjectServer(context),
        'repocreds.RepoCredsService': new RepoCredsServer(context),
        'repository.RepositoryService': new RepositoryServer(context, hydratorEnabled),
        'session.SessionService': new SessionServer(context, {
          limitLogins: createLoginLimiter(env, logger),
          onLogin: (status) => metrics.login(status),
        }),
        'version.VersionService': new VersionServer({ disableAuth }),
        ...others,
      }),
      methods: [...this.#health.methods, ...reflectionMethods(() => dispatcher.serviceNames)],
      interceptors: [
        unescapeUrls,
        logCalls(logger),
        metrics.calls.countCalls,
        endStreams(this.#closing.signal),
        ...(disableAuth ? [] : [authenticateCalls(authenticator)]),
        requireClient(CLIENT_CONSTRAINT),
        logRequests(logger),
        goStatusCodes,
      ],
      logger,
    });
    return dispatcher;
  }

  async #createHandlers(context: ServerContext, sso: SingleSignOn): Promise<Record<string, HttpHandler>> {
    const options = this.#options;
    const { baseHref, rootPath, staticAssets, extensionsDirectory, cliPath, logger } = options;
    if (staticAssets !== '' && !(await exists(staticAssets)))
      logger.warn(`Static assets directory "${staticAssets}" does not exist, using only embedded assets`);
    const files = createStaticFilesHandler({ ...options, uiAssets: options.uiAssets });
    return {
      '/': files,
      '/api/badge': createBadgeHandler(context),
      '/auth/logout': createLogoutHandler({ ...context, baseHref, rootPath }),
      ...sso.handlers(files),
      ...(options.swaggerUi && swaggerHandlers()),
      '/extensions.js': createExtensionScriptHandler(extensionsDirectory, options),
      ...(cliPath !== undefined && downloadHandlers(cliPath)),
    };
  }
}

const exists = (path: string): Promise<boolean> =>
  accessFile(path, constants.R_OK).then(
    () => true,
    () => false,
  );

/** The command line program, also under the name with the architecture that old links have. */
function downloadHandlers(path: string): Record<string, HttpHandler> {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const download: HttpHandler = async (request, response) => {
    const file = await openFile(path);
    if (file !== undefined) return sendFile(request, response, file, { gzip: false });
    respondText(response, 404, '404 page not found');
    return undefined;
  };
  return { '/download/argocd-linux': download, [`/download/argocd-linux-${arch}`]: download };
}
