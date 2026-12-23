/** Makes the {@link ServerContext} of an API server. */
import type { Application, ApplicationSet, AppProject } from '../api/types.ts';
import { DEFAULT_PROJECT, IN_CLUSTER_SERVER } from '../application/index.ts';
import { watchObjects } from '../application/kube-client.ts';
import { ResourceStore, type StoredObject, type StoreEvent } from '../application/store.ts';
import { MemoryTokenStorage, SessionManager, SharedTokenStorage } from '../auth/index.ts';
import type { OpenCache } from '../cache/index.ts';
import { hasReason } from '../cluster/api-error.ts';
import type { KubeClient, ResourceType } from '../cluster/client.ts';
import { withContext } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { AuditLogger, isNamespaceEnabled } from '../project/index.ts';
import { BUILTIN_POLICY, Enforcer, ProjectAwareEnforcer } from '../rbac/index.ts';
import type { RepoService } from '../repo/types.ts';
import { withRpcErrors } from '../rpc/index.ts';
import {
  type Database,
  followRbacConfig,
  kubeObjectSource,
  projectContext,
  type SettingsManager,
} from '../settings/index.ts';
import { Access, type ClusterClients, KeyLock, type ServerContext } from './context.ts';
import { normalizeProjects } from './project.ts';
import { APPLICATION_SETS, APPLICATIONS, EVENTS, PROJECTS } from './resource-types.ts';
import { SingleSignOn, type SingleSignOnOptions } from './single-sign-on.ts';

/** What the context is made of. */
export interface OpenContextOptions extends Pick<SingleSignOnOptions, 'baseHref' | 'dex'> {
  readonly kube: KubeClient;
  readonly settings: SettingsManager;
  readonly database: Database;
  readonly cache: Pick<OpenCache, 'client' | 'appState' | 'redis'>;
  readonly repoService: RepoService;
  readonly clusters: ClusterClients;
  readonly applicationNamespaces: readonly string[];
  readonly disableAuth: boolean;
  /** Reasons of the Kubernetes events to create. */
  readonly enabledEvents: readonly string[];
  readonly env?: Environment;
  readonly logger: Logger;
}

/** The context, and single sign-on, which only the HTTP side needs. */
export interface OpenContext extends AsyncDisposable {
  readonly context: ServerContext;
  readonly sso: SingleSignOn;
}

/** Reads everything and follows its changes until it is disposed. */
export async function openContext(options: OpenContextOptions): Promise<OpenContext> {
  const { kube, settings, database, cache, applicationNamespaces, disableAuth, logger } = options;
  const namespace = settings.getNamespace();
  const abort = new AbortController();
  const { signal } = abort;
  const running: Promise<unknown>[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  const close = async (): Promise<void> => {
    abort.abort();
    for (const cleanup of cleanups) await cleanup();
    await Promise.allSettled(running);
  };

  /** Resolves when a store has all objects. */
  const follow = <T extends StoredObject>(
    type: ResourceType,
    selection: { namespace?: string },
    isWanted: (object: T) => boolean = () => true,
  ): { store: ResourceStore<T>; ready: Promise<void> } => {
    const store = new ResourceStore<T>(logger);
    // The definitions of the kinds have schemas, so the API server has checked the types already.
    const read = (object: KubernetesObject): T => object as object as T;
    const watch = (until: AbortSignal): AsyncIterable<StoreEvent<T>> =>
      onlyWanted(watchObjects(kube, type, read, { ...selection, signal: until }), isWanted);
    const ready = new Promise<void>((resolve) => {
      running.push(store.follow(watch, signal, resolve));
    });
    return { store, ready };
  };

  try {
    await createDefaultProject(kube, namespace, signal);
    warnAboutLocalCluster(options);
    await normalizeProjects({ kube, logger, namespace }, signal);

    const inside = { namespace };
    const isEnabled = ({ metadata }: StoredObject): boolean =>
      isNamespaceEnabled(metadata.namespace ?? '', namespace, applicationNamespaces);
    const anywhere = applicationNamespaces.length > 0 ? {} : inside;
    const projects = follow<AppProject>(PROJECTS, inside);
    const applications = follow<Application>(APPLICATIONS, anywhere, isEnabled);
    const applicationSets = follow<ApplicationSet>(APPLICATION_SETS, anywhere, isEnabled);
    const findProject = (name: string): AppProject | undefined => projects.store.get(`${namespace}/${name}`);

    const enforcer = new Enforcer({ logger });
    enforcer.setBuiltinPolicy(BUILTIN_POLICY);
    enforcer.setEnabled(!disableAuth);
    const projectEnforcer = new ProjectAwareEnforcer(enforcer, findProject);
    enforcer.setClaimsEnforcer((claims, request) => projectEnforcer.enforceClaims(claims, request));
    const policies = new Promise<void>((resolve, reject) => {
      const source = kubeObjectSource(kube, namespace);
      const following = followRbacConfig(
        source,
        { enforcer, projectEnforcer },
        { signal, logger, onReady: resolve },
      );
      running.push(following.catch(reject));
    });

    const storage = cache.redis ? new SharedTokenStorage(cache.redis, { logger }) : new MemoryTokenStorage();
    if (storage instanceof SharedTokenStorage) {
      cleanups.push(() => storage.close());
      await storage.start();
    }
    const sso = new SingleSignOn({ ...options, cache: cache.client });
    cleanups.push(() => sso[Symbol.dispose]());

    await Promise.all([policies, projects.ready, applications.ready, applicationSets.ready]);
    const context: ServerContext = {
      namespace,
      applicationNamespaces,
      settings,
      database,
      sessions: new SessionManager({
        ...options,
        getProject: findProject,
        storage,
        getProvider: () => sso.getClient()?.provider,
      }),
      access: new Access(enforcer, projectEnforcer),
      applications: applications.store,
      applicationSets: applicationSets.store,
      projects: projects.store,
      projectContext: projectContext(settings, database, findProject, logger),
      projectLocks: new KeyLock(),
      kube,
      clusters: options.clusters,
      repoService: withRpcErrors(options.repoService),
      appState: cache.appState,
      audit: new AuditLogger({
        namespace,
        component: 'argocd-server',
        enabledReasons: options.enabledEvents,
        createEvent: (event) =>
          kube.create(EVENTS, event, { namespace: event.metadata?.namespace ?? namespace }),
        logger,
      }),
      logger,
      now: Date.now,
    };
    return { context, sso, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Leaves out the objects of namespaces that Argo CD must not look at. */
async function* onlyWanted<T>(
  events: AsyncIterable<StoreEvent<T>>,
  isWanted: (object: T) => boolean,
): AsyncGenerator<StoreEvent<T>> {
  for await (const event of events) {
    if (event.type === 'SYNC') yield { type: 'SYNC', objects: event.objects.filter(isWanted) };
    else if (isWanted(event.object)) yield event;
  }
}

/** Applications without a project need one that allows everything. */
async function createDefaultProject(kube: KubeClient, namespace: string, signal: AbortSignal): Promise<void> {
  const options = { namespace, signal };
  try {
    await kube.get(PROJECTS, DEFAULT_PROJECT, options);
    return;
  } catch (error) {
    if (!hasReason(error, 'NotFound')) throw error;
  }
  const project = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: DEFAULT_PROJECT, namespace },
    spec: {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      clusterResourceWhitelist: [{ group: '*', kind: '*' }],
    },
  };
  await withContext(
    'failed to create the default project',
    kube.create(PROJECTS, project, options).catch((error: unknown) => {
      if (!hasReason(error, 'AlreadyExists')) throw error;
    }),
  );
}

function warnAboutLocalCluster({ settings, database, logger }: OpenContextOptions): void {
  if (settings.isInClusterEnabled()) return;
  for (const { server, name } of database.listClusters())
    if (server === IN_CLUSTER_SERVER)
      logger.warn(
        `cluster ${quote(name ?? '')} uses in-cluster server address but it's disabled in Argo CD settings`,
      );
}
