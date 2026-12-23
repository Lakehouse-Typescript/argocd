/** The notifications controller. */
import type { Application } from '../api/types.ts';
import { projectOf } from '../application/index.ts';
import { storeKey } from '../application/store.ts';
import { repeat, throwIfAborted } from '../async.ts';
import { WorkQueue } from '../controller/work-queue.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import type { NotificationsApi } from './api.ts';
import { NotificationsApis } from './apis.ts';
import { RepoServerQueries, type RepoServerQueriesOptions } from './argocd-service.ts';
import { type HttpSettings, httpSettings } from './http.ts';
import {
  ControllerObjects,
  DEFAULT_CONFIG_MAP_NAME,
  DEFAULT_SECRET_NAME,
  type NotificationsKube,
} from './objects.ts';
import { Processor } from './processor.ts';
import { isSyncStatusRefreshed } from './sync-status.ts';

/** How often all applications are looked at without a change: conditions can depend on the time. */
const RESYNC_MS = 60_000;
/** Time that a notification may take when the controller stops. */
const SHUTDOWN_MS = 10_000;
const PATCH_TIMEOUT_MS = 30_000;

/** Options of {@link NotificationsController}. The defaults are those of the original. */
export interface NotificationsControllerOptions extends Omit<RepoServerQueriesOptions, 'getProject'> {
  /** The cluster that Argo CD runs in. A `KubeClient` fits; the caller closes it. */
  kube: NotificationsKube;
  /** Namespace of Argo CD. */
  namespace: string;
  /** Other namespaces with applications; patterns are allowed. */
  applicationNamespaces?: readonly string[];
  /** Selects the applications by their labels. */
  appLabelSelector?: string;
  /** Applications to work on at the same time; 1 by default. */
  processors?: number;
  configMapName?: string;
  secretName?: string;
  /** Lets users have settings in the namespaces of their applications. */
  selfService?: boolean;
  /** Everything that the controller measures goes here. */
  metrics?: MetricsRegistry;
  /** Settings of the connections to the services, if they are not those of the environment. */
  http?: Partial<HttpSettings>;
  /** The current time in milliseconds. */
  now?: () => number;
  logger?: Logger;
}

/** Reads the options that the original takes from environment variables. */
export function notificationsOptionsFromEnv(
  env: Environment = process.env,
  logger: Logger = silentLogger,
): Pick<NotificationsControllerOptions, 'applicationNamespaces' | 'processors' | 'selfService'> {
  const read = new EnvironmentReader(env, logger);
  return {
    applicationNamespaces: read.list('ARGOCD_APPLICATION_NAMESPACES'),
    processors: read.integer('ARGOCD_NOTIFICATION_CONTROLLER_PROCESSORS_COUNT', 1, 1),
    selfService: read.boolean('ARGOCD_NOTIFICATION_CONTROLLER_SELF_SERVICE_NOTIFICATION_ENABLED', false),
  };
}

/** Sends notifications about applications until it is closed. */
export class NotificationsController implements AsyncDisposable {
  readonly metrics: MetricsRegistry;
  readonly #options: NotificationsControllerOptions;
  readonly #logger: Logger;
  readonly #objects: ControllerObjects;
  readonly #apis: NotificationsApis;
  readonly #processor: Processor;
  readonly #queue: WorkQueue;
  /** Aborted when the controller stops. */
  readonly #stop = new AbortController();
  /** Aborted when it cannot wait any longer for the notifications that it is sending. */
  readonly #abandon = new AbortController();
  #running: Promise<unknown> = Promise.resolve();

  private constructor(options: NotificationsControllerOptions) {
    const { kube, namespace, logger = silentLogger, now = Date.now, selfService = false } = options;
    const { configMapName = DEFAULT_CONFIG_MAP_NAME, secretName = DEFAULT_SECRET_NAME } = options;
    this.#options = options;
    this.#logger = logger;
    this.metrics = options.metrics ?? new MetricsRegistry();
    this.#queue = new WorkQueue({ logger });
    this.#objects = new ControllerObjects({
      kube,
      namespace,
      applicationNamespaces: options.applicationNamespaces ?? [],
      labelSelector: options.appLabelSelector ?? '',
      configMapName,
      secretName,
      hasSelfService: selfService,
      logger,
    });
    const { applications, projects, configMaps, secrets } = this.#objects;
    this.#apis = new NotificationsApis({
      namespace,
      configMapName,
      secretName,
      configMaps,
      secrets,
      service: new RepoServerQueries({
        ...options,
        getProject: (name, signal) => this.#objects.getProject(name, signal),
      }),
      hasSelfService: selfService,
      http: httpSettings(options.http, logger),
      logger,
      now,
    });
    this.#processor = new Processor({
      namespace,
      projectOf: (app) => projects.get(`${namespace}/${projectOf(app)}`),
      metrics: this.metrics,
      now,
    });
    applications.onChange(({ after }) => {
      if (after) this.#queue.add(storeKey(after));
    });
  }

  /** Starts a controller. Waits until it knows all applications, or until the signal is aborted. */
  static async start(
    options: NotificationsControllerOptions,
    signal?: AbortSignal,
  ): Promise<NotificationsController> {
    const controller = new NotificationsController(options);
    const stop = (): void => controller.#stop.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      throwIfAborted(signal);
      await controller.#start();
      throwIfAborted(signal);
      return controller;
    } catch (error) {
      await controller.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  async #start(): Promise<void> {
    const { signal } = this.#stop;
    let following: Promise<void> = Promise.resolve();
    const ready = new Promise<void>((resolve) => {
      following = this.#objects.follow(signal, resolve);
    });
    this.#running = following;
    await Promise.race([ready, following]);
    if (!signal.aborted) this.#running = Promise.all([following, this.#work(signal)]);
  }

  async #work(signal: AbortSignal): Promise<void> {
    this.#logger.warn('Controller is running.');
    const lookAtAll = (): void => {
      for (const app of this.#objects.applications.values()) this.#queue.add(storeKey(app));
    };
    const { processors = 1 } = this.#options;
    await Promise.all([
      this.#queue.run(processors, (key) => this.#process(key, this.#abandon.signal), signal),
      repeat(RESYNC_MS, lookAtAll, signal),
    ]);
    this.#logger.warn('Controller has stopped.');
  }

  /** Stops. Notifications that are being sent get some seconds, so that they are not sent again later. */
  async close(): Promise<void> {
    this.#stop.abort();
    const timer = setTimeout(() => this.#abandon.abort(), SHUTDOWN_MS);
    await this.#running;
    clearTimeout(timer);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #process(key: string, signal: AbortSignal): Promise<void> {
    const app = this.#objects.applications.get(key);
    // It may have been deleted while it waited.
    if (!app) return;
    const logger = this.#logger.with({ resource: key });
    logger.info('Start processing');
    const reason = this.#reasonToSkip(app);
    if (reason) {
      logger.info(`Processing skipped: ${reason}`);
      return;
    }
    const { namespace, selfService = false } = this.#options;
    const { apis, error } = this.#apis.forNamespace(selfService ? (app.metadata.namespace ?? '') : namespace);
    if (error) {
      logger.error(`Failed to get api${selfService ? ' with namespace' : ''}: ${error.message}`);
      if (!selfService) return;
    }
    for (const api of apis) {
      // The settings before may have changed the annotations.
      const current = this.#objects.applications.get(key);
      if (!current) return;
      await this.#processWith(api, current, logger, signal);
    }
    logger.info('Processing completed');
  }

  #reasonToSkip(app: Application): string | undefined {
    const { name, namespace = '' } = app.metadata;
    if (!this.#objects.isAllowed(namespace)) {
      return 'app is not in one of the application-namespaces, nor the notification controller namespace';
    }
    return isSyncStatusRefreshed(app, this.#logger.with({ app: name }))
      ? undefined
      : 'sync status out of date';
  }

  async #processWith(
    api: NotificationsApi,
    app: Application,
    logger: Logger,
    signal: AbortSignal,
  ): Promise<void> {
    const annotations = await this.#processor.process(api, app, logger, signal);
    const patch = annotationsPatch(app.metadata.annotations ?? {}, annotations);
    if (!patch) return;
    try {
      // What was sent has to be remembered, even when the controller stops.
      await this.#objects.annotate(app, patch, AbortSignal.timeout(PATCH_TIMEOUT_MS));
    } catch (error) {
      logger.error(`Failed to patch resource: ${errorMessage(error)}`);
    }
  }
}

/** The merge patch from one set of annotations to another; undefined when they are equal. */
function annotationsPatch(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): Record<string, string | null> | undefined {
  const removed = Object.keys(before).filter((key) => !Object.hasOwn(after, key));
  const isChanged = Object.entries(after).some(([key, value]) => before[key] !== value);
  if (removed.length === 0 && !isChanged) return undefined;
  return { ...after, ...Object.fromEntries(removed.map((key) => [key, null])) };
}
