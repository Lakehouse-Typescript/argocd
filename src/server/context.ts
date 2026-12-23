/**
 * What the services of the API server share.
 *
 * `ApiServer` makes one {@link ServerContext}. A service is a class or a function that names the parts it uses, so that
 * tests only have to provide those:
 *
 * ```ts
 * export class CertificateServer implements CertificateService<ServerExtra> {
 *   constructor(context: Pick<ServerContext, 'access' | 'database'>) { … }
 * }
 * ```
 *
 * The claims of the user are in the `ServerCall` that every method gets: `access.require(call, 'clusters', 'get', …)`,
 * `usernameOf(call.claims)` of `src/auth`. More that several services need: `rbacName` and `isNamespaceEnabled` of
 * `src/project`, `src/deeplinks`, and `events.ts` in this directory.
 */
import type { Application, ApplicationSet, AppProject } from '../api/types.ts';
import type { ResourceStore } from '../application/store.ts';
import type { SessionManager } from '../auth/session-manager.ts';
import type { StoredAppState } from '../cache/app-state.ts';
import type { KubeClient } from '../cluster/client.ts';
import type { Logger } from '../log.ts';
import type { ProjectContext } from '../project/app-project.ts';
import type { AuditLogger } from '../project/audit-log.ts';
import type { RepoService } from '../repo/types.ts';
import type { Database } from '../settings/database.ts';
import type { SettingsManager } from '../settings/manager.ts';
import type { Access } from './access.ts';
import type { ClusterClients } from './cluster-clients.ts';
import type { KeyLock } from './key-lock.ts';

export { Access, type Caller, permissionDenied, scopedObject } from './access.ts';
export { type ClusterAccess, ClusterClients } from './cluster-clients.ts';
export { KeyLock } from './key-lock.ts';

/** Everything that the services of the API server share. */
export interface ServerContext {
  /** Namespace of Argo CD itself, with all projects and settings. */
  readonly namespace: string;
  /** Patterns of the other namespaces that may have applications, from `--application-namespaces`. */
  readonly applicationNamespaces: readonly string[];

  /** `argocd-cm`, `argocd-secret` and local accounts. */
  readonly settings: SettingsManager;
  /** Clusters, repositories, credentials, certificates and keys. */
  readonly database: Database;
  /** Issues and checks tokens. */
  readonly sessions: SessionManager;
  /** Asks the access policies. */
  readonly access: Access;

  /**
   * Up-to-date copies from the watches, by `namespace/name`. Only applications in enabled namespaces are there. Nobody
   * may change the objects. Give objects that you wrote to `writeBack`, so that the next call sees them.
   */
  readonly applications: ResourceStore<Application>;
  readonly applicationSets: ResourceStore<ApplicationSet>;
  readonly projects: ResourceStore<AppProject>;
  /** For the functions of `src/project` that find projects together with all they inherit. */
  readonly projectContext: ProjectContext;
  /** Hold the lock of a project by its name: `shared` to create an application in it, `exclusive` to change it. */
  readonly projectLocks: KeyLock;

  /** The API server of the cluster that Argo CD runs in. */
  readonly kube: KubeClient;
  /** The clusters that applications are deployed to. */
  readonly clusters: ClusterClients;
  readonly repoService: RepoService;
  /** What the controller has found out about applications, clusters and repositories. */
  readonly appState: StoredAppState;

  /** Records what users do as Kubernetes events. */
  readonly audit: AuditLogger;
  readonly logger: Logger;
  /** The current time in milliseconds since 1970. */
  readonly now: () => number;
}
