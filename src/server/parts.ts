/** The parts of the API server that are about applications, for the option `parts` of `ApiServer`. */
import { KubeApplications } from '../application/kube-client.ts';
import { generatorServices } from '../applicationset/index.ts';
import type { OpenCache } from '../cache/index.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { type Logger, silentLogger } from '../log.ts';
import { RepoCache } from '../repo/repo-cache.ts';
import { WebhookHandler } from '../webhook/index.ts';
import type { PartsTools, ServerParts } from './api-server.ts';
import { ApplicationServer } from './application/index.ts';
import { TerminalServer } from './application/terminal.ts';
import { ApplicationSetServer } from './applicationset/index.ts';
import { ExtensionServer } from './extension/index.ts';

/** What {@link applicationParts} needs besides the context of the server. The caller closes what it passes. */
export interface ApplicationPartsOptions {
  /** Answer `/extensions/`; false by default. */
  readonly enableProxyExtension?: boolean;
  /** Webhook events to work on at the same time; 50 by default. */
  readonly webhookParallelism?: number;
  /** Refreshes to ask for at the same time because of webhooks; 20 by default. */
  readonly webhookRefreshWorkers?: number;
  /** Allow syncs that replace objects; true by default. */
  readonly syncWithReplaceAllowed?: boolean;
  /**
   * The cache of the repo server, in which webhooks move manifests on to commits that do not concern them. Without it,
   * the repo server renders those manifests again.
   */
  readonly repoServerCache?: Pick<OpenCache, 'items'>;
  /** How long manifests that were moved stay in that cache; 24 hours by default. */
  readonly repoCacheExpirationMs?: number;

  /** File with certificate authorities of the providers that ApplicationSets read. */
  readonly scmRootCaPath?: string;
  /** Let ApplicationSets read from such providers; true by default. */
  readonly enableScmProviders?: boolean;
  /** Addresses of providers that ApplicationSets may use; all when it is empty. */
  readonly allowedScmProviders?: readonly string[];
  /** Use globs in which `*` does not cross directories for the files of the Git generator. */
  readonly newGitFileGlobbing?: boolean;
  /** Count requests to GitHub. */
  readonly gitHubApiMetrics?: boolean;

  /** For the settings without a flag; that of the process by default. */
  readonly env?: Environment;
  readonly logger?: Logger;
}

/** Longest time to work on webhook events that are still waiting when the server closes. */
const WEBHOOK_GRACE_MS = 5000;

/** Makes the services for applications and ApplicationSets, and the handlers for webhooks, terminals and extensions. */
export const applicationParts =
  (options: ApplicationPartsOptions = {}) =>
  ({ context, metrics, closing, withSession }: PartsTools): Required<ServerParts> => {
    const { env = process.env, logger = silentLogger, syncWithReplaceAllowed = true } = options;
    const watchBufferSize = new EnvironmentReader(env, logger).integer('ARGOCD_WATCH_API_BUFFER_SIZE', 1000);
    const applications = new ApplicationServer(context, {
      isReplaceAllowed: syncWithReplaceAllowed,
      watchBufferSize,
    });
    const generators = generatorsOf(options, context, metrics);
    const applicationSets = new ApplicationSetServer(context, { generators, watchBufferSize });
    const terminals = new TerminalServer(context, { applications });
    closing.addEventListener('abort', () => void terminals.close(), { once: true });
    const webhooks = webhooksOf(options, context, metrics);
    const extensions = options.enableProxyExtension ? new ExtensionServer(context, metrics) : undefined;
    return {
      services: {
        'application.ApplicationService': applications,
        'applicationset.ApplicationSetService': applicationSets,
      },
      handlers: {
        '/api/webhook': webhooks.handle,
        '/terminal': withSession((...request) => terminals.handle(...request)),
        ...(extensions && { '/extensions/': withSession((...request) => extensions.handle(...request)) }),
      },
      async close() {
        extensions?.close();
        applications.close();
        applicationSets.close();
        await Promise.all([terminals.close(), webhooks.close(AbortSignal.timeout(WEBHOOK_GRACE_MS))]);
      },
    };
  };

function generatorsOf(
  options: ApplicationPartsOptions,
  { kube, settings, repoService }: PartsTools['context'],
  { registry }: PartsTools['metrics'],
): ReturnType<typeof generatorServices> {
  const { env = process.env, logger = silentLogger } = options;
  const scm = {
    enabled: options.enableScmProviders ?? true,
    allowedProviders: options.allowedScmProviders ?? [],
    rootCaPath: options.scmRootCaPath ?? '',
    gitHubApiMetrics: options.gitHubApiMetrics ?? false,
    // Users of the API could otherwise send any secret in the namespace of Argo CD to a server of theirs.
    strictTokenRefs: true,
  };
  const read = new EnvironmentReader(env, logger);
  return generatorServices(
    {
      kube,
      settings,
      repositories: repoService,
      scm,
      submoduleEnabled: read.boolean('ARGOCD_GIT_MODULES_ENABLED', true),
      newGitFileGlobbing: options.newGitFileGlobbing ?? false,
      env,
      logger,
    },
    registry,
  );
}

function webhooksOf(
  options: ApplicationPartsOptions,
  context: PartsTools['context'],
  { registry }: PartsTools['metrics'],
): WebhookHandler {
  const { env = process.env, logger = silentLogger, repoServerCache, repoCacheExpirationMs } = options;
  const { webhookParallelism, webhookRefreshWorkers } = options;
  const repoCache = repoServerCache
    ? new RepoCache(repoServerCache.items, {
        ...(repoCacheExpirationMs !== undefined && { repoExpirationMs: repoCacheExpirationMs }),
        logger,
      })
    : { moveManifests: async () => false };
  return new WebhookHandler({
    ...context,
    client: new KubeApplications(context.kube, { namespace: context.namespace }),
    repoCache,
    isCacheWarmingDisabled:
      repoServerCache === undefined || env['ARGOCD_WEBHOOK_MANIFEST_CACHE_WARM_DISABLED'] === 'true',
    ...(webhookParallelism !== undefined && { parallelism: webhookParallelism }),
    ...(webhookRefreshWorkers !== undefined && { refreshWorkers: webhookRefreshWorkers }),
    metrics: registry,
    logger,
  });
}
