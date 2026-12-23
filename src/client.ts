/** A client for the API of Argo CD. It works with servers of this package and with the original. */
import type { ConnectionOptions } from 'node:tls';
import type { Application } from './api/types.ts';
import { sleep, throwIfAborted } from './async.ts';
import { ArgoError } from './errors.ts';
import {
  type CallOptions,
  type ClientExtra,
  RpcClient,
  type Services,
  Status,
  statusOf,
} from './rpc/index.ts';
import type { ApplicationQuery } from './rpc/messages.ts';
import { ARGO_CD_VERSION } from './version.ts';

/** Options of {@link ArgoCdClient}. */
export interface ArgoCdClientOptions {
  /**
   * Address of the server, such as `https://argocd.example.com`, `https://example.com/argocd`, `http://localhost:8080` or
   * `argocd.example.com:443`. Without `http://` the connection is encrypted.
   */
  readonly server: string;
  /**
   * The token of an account or a project, or what {@link ArgoCdClient.login} returned. A function is asked before every
   * call, so that tokens can be renewed.
   */
  readonly token?: string | (() => string | Promise<string>);
  /**
   * Use gRPC-Web, for servers behind a proxy that does not pass HTTP/2 on. It is always used when `server` has a path;
   * false by default.
   */
  readonly grpcWeb?: boolean;
  /**
   * How to check the certificate of the server, and certificates to log in with: `ca`, `cert`, `key`, `servername`. For a
   * self-signed certificate pass it as `ca`; `rejectUnauthorized: false` accepts any certificate, also that of an attacker.
   */
  readonly tls?: ConnectionOptions;
  /** Sent with every call, for proxies in front of the server. */
  readonly headers?: Readonly<Record<string, string>>;
  /** How often to try a call when the server is not available, with a second in between; 3 by default. */
  readonly attempts?: number;
  /** Time limit in milliseconds for each attempt of a call that has a single answer; none by default. */
  readonly timeoutMs?: number;
}

/** Which application, for {@link ArgoCdClient.waitForApplication}. */
export interface ApplicationName {
  /** The name of the application. */
  readonly name: string;
  /** Its project. With it, servers say when there is no such application. */
  readonly project?: string;
  /** Its namespace; that of Argo CD by default. */
  readonly appNamespace?: string;
}

/** What {@link ArgoCdClient.waitForApplication} waits for. */
export interface WaitForApplicationOptions {
  /** The cluster has what the source describes; true by default. */
  readonly synced?: boolean;
  /** All resources are healthy; true by default. */
  readonly healthy?: boolean;
  /** Throws TIMEOUT after so many milliseconds; 5 minutes by default, 0 for no limit. */
  readonly timeoutMs?: number;
  /** Stops waiting. Then it throws ABORTED. */
  readonly signal?: AbortSignal;
}

/** The services of the API by the names of the properties of {@link ArgoCdClient}. */
const SERVICES = {
  accounts: 'account.AccountService',
  applications: 'application.ApplicationService',
  applicationSets: 'applicationset.ApplicationSetService',
  certificates: 'certificate.CertificateService',
  clusters: 'cluster.ClusterService',
  gpgKeys: 'gpgkey.GPGKeyService',
  notifications: 'notification.NotificationService',
  projects: 'project.ProjectService',
  repositories: 'repository.RepositoryService',
  repositoryCredentials: 'repocreds.RepoCredsService',
  sessions: 'session.SessionService',
  settings: 'cluster.SettingsService',
  version: 'version.VersionService',
} as const;

/** An answer. A list always has `items`, also when there are none. */
type Answer<Message> = Message extends { items: (infer Item)[] | null }
  ? Omit<Message, 'items'> & { items: Item[] }
  : Message;

type Methods<Type> = {
  readonly [Name in keyof Type]: Type[Name] extends (...args: infer Args) => Promise<infer Message>
    ? (...args: Args) => Promise<Answer<Message>>
    : Type[Name];
};

type Service<K extends keyof typeof SERVICES> = Methods<Services<ClientExtra>[(typeof SERVICES)[K]]>;

const WAIT_TIMEOUT_MS = 5 * 60_000;
const RETRY_DELAY_MS = 1000;

/**
 * Calls the API of Argo CD over gRPC. It connects with the first call.
 *
 * Methods take and return the messages of the original API, with its names of fields. They throw `RpcError`, which is an
 * {@link ArgoError} with a `code` such as `NOT_FOUND` or `PERMISSION_DENIED`. Methods that watch something return an
 * `AsyncIterable`; `break` ends them.
 *
 * @example
 * ```ts
 * const client = new ArgoCdClient({ server: 'https://argocd.example.com', token: process.env.ARGOCD_TOKEN });
 * await client.applications.sync({ name: 'guestbook' });
 * const application = await client.waitForApplication('guestbook');
 * console.log(application.status?.sync?.revision);
 * await client.close();
 * ```
 */
export class ArgoCdClient implements AsyncDisposable {
  /** Users, their passwords and tokens, and what they may do. */
  readonly accounts: Service<'accounts'>;
  /** Applications: create, change, sync, roll back, delete, and look at their resources and logs. */
  readonly applications: Service<'applications'>;
  /** ApplicationSets, which generate applications. */
  readonly applicationSets: Service<'applicationSets'>;
  /** TLS certificates and SSH known hosts of repositories. */
  readonly certificates: Service<'certificates'>;
  /** The clusters that applications are deployed to. */
  readonly clusters: Service<'clusters'>;
  /** Keys for the signatures of commits. */
  readonly gpgKeys: Service<'gpgKeys'>;
  /** The services, templates and triggers that notifications can use. */
  readonly notifications: Service<'notifications'>;
  /** Projects: what their applications may use, roles, tokens and sync windows. */
  readonly projects: Service<'projects'>;
  /** Repositories, and what is in them. */
  readonly repositories: Service<'repositories'>;
  /** Credentials for all repositories whose URL starts in the same way. */
  readonly repositoryCredentials: Service<'repositoryCredentials'>;
  /** The current user. {@link login} and {@link logout} are more convenient. */
  readonly sessions: Service<'sessions'>;
  /** Public settings of the server. */
  readonly settings: Service<'settings'>;
  /** Versions of the server and its tools. */
  readonly version: Service<'version'>;
  readonly #rpc: RpcClient;
  #token: ArgoCdClientOptions['token'];

  constructor(options: ArgoCdClientOptions) {
    const { tls = {}, grpcWeb = false, attempts = 3, timeoutMs, headers = {} } = options;
    const { address, isEncrypted, rootPath } = parseServer(options.server);
    this.#token = options.token;
    this.#rpc = new RpcClient({
      address,
      tls: isEncrypted ? tls : false,
      grpcWeb,
      rootPath,
      metadata: async () => {
        const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
        return { ...headers, ...(token !== undefined && token !== '' && { token }) };
      },
      userAgent: `argocd-client/v${ARGO_CD_VERSION}`,
      attempts,
      // Only checksums are that long, and nobody calculates with them.
      exactIntegers: false,
      emptyItems: true,
      ...(timeoutMs !== undefined && { timeoutMs }),
    });
    const service = <K extends keyof typeof SERVICES>(name: K): Service<K> =>
      this.#rpc.service(SERVICES[name]) as unknown as Service<K>;
    this.accounts = service('accounts');
    this.applications = service('applications');
    this.applicationSets = service('applicationSets');
    this.certificates = service('certificates');
    this.clusters = service('clusters');
    this.gpgKeys = service('gpgKeys');
    this.notifications = service('notifications');
    this.projects = service('projects');
    this.repositories = service('repositories');
    this.repositoryCredentials = service('repositoryCredentials');
    this.sessions = service('sessions');
    this.settings = service('settings');
    this.version = service('version');
  }

  /**
   * Logs in with a local account. The client uses the token for all further calls.
   *
   * @returns The token, which is valid for 24 hours unless the settings say otherwise.
   */
  async login(username: string, password: string, options: CallOptions = {}): Promise<string> {
    const { token = '' } = await this.sessions.create({ username, password }, options);
    this.#token = token;
    return token;
  }

  /** Forgets the token. */
  logout(): void {
    this.#token = undefined;
  }

  /**
   * Waits until an application is synced and healthy and no operation is running, and returns it. Throws TIMEOUT when the
   * time is up, and NOT_FOUND when the application is deleted. When there is none, servers answer PERMISSION_DENIED unless
   * the project is given, so that nobody can find out what others have.
   *
   * @param application The name, or also the project and the namespace.
   */
  async waitForApplication(
    application: string | ApplicationName,
    options: WaitForApplicationOptions = {},
  ): Promise<Application> {
    const { timeoutMs = WAIT_TIMEOUT_MS, signal } = options;
    const { name, appNamespace, project }: ApplicationName =
      typeof application === 'string' ? { name: application } : application;
    const query = {
      name,
      ...(appNamespace !== undefined && { appNamespace }),
      ...(project !== undefined && { project: [project] }),
    };
    const limit = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const stop = AbortSignal.any([signal, limit].filter((item) => item !== undefined));
    let last: Application | undefined;
    try {
      for await (const seen of this.#states(query, stop)) {
        last = seen;
        if (isReached(seen, options)) return seen;
      }
    } catch (error) {
      throwIfAborted(signal);
      if (!limit?.aborted) throw error;
    }
    throwIfAborted(signal);
    throw new ArgoError(
      'TIMEOUT',
      `application ${name} is not ready after ${timeoutMs} ms: ${stateOf(last)}`,
    );
  }

  /** The states of an application, beginning with the current one. */
  async *#states(query: ApplicationQuery, signal: AbortSignal): AsyncGenerator<Application> {
    while (!signal.aborted) {
      const current = await this.applications.get(query, { signal });
      yield current;
      const { resourceVersion = '' } = current.metadata;
      try {
        for await (const { type, application } of this.applications.watch(
          { ...query, resourceVersion },
          { signal },
        )) {
          if (type === 'DELETED') throw new ArgoError('NOT_FOUND', `application ${query.name} was deleted`);
          yield application;
        }
      } catch (error) {
        const { code } = statusOf(error);
        const isEnded = code === Status.Unavailable || code === Status.ResourceExhausted;
        if (signal.aborted || !isEnded) throw error;
      }
      await sleep(RETRY_DELAY_MS, signal);
    }
  }

  /** Ends all calls and closes the connection. */
  close(): Promise<void> {
    return this.#rpc.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

function parseServer(server: string): { address: string; isEncrypted: boolean; rootPath: string } {
  const invalid = (): ArgoError =>
    new ArgoError('INVALID_ARGUMENT', `invalid server address ${JSON.stringify(server)}`);
  const text = server.includes('://') ? server : `https://${server}`;
  if (!URL.canParse(text)) throw invalid();
  const { protocol, hostname, port, pathname, search, hash, username } = new URL(text);
  const isEncrypted = protocol === 'https:';
  if (hostname === '' || (!isEncrypted && protocol !== 'http:') || search + hash + username !== '')
    throw invalid();
  return {
    address: `${hostname}:${port || (isEncrypted ? 443 : 80)}`,
    isEncrypted,
    rootPath: pathname.replace(/\/+$/, ''),
  };
}

function isReached(application: Application, options: WaitForApplicationOptions): boolean {
  const { synced = true, healthy = true } = options;
  const { status = {}, metadata } = application;
  if (isOperating(application) || metadata.deletionTimestamp !== undefined) return false;
  return (!synced || status.sync?.status === 'Synced') && (!healthy || status.health?.status === 'Healthy');
}

/** Also true after an operation, until the state of the application is newer than its end. */
function isOperating({ operation, status }: Application): boolean {
  if (operation !== undefined) return true;
  const { operationState, reconciledAt } = status ?? {};
  if (operationState === undefined) return false;
  const { finishedAt } = operationState;
  return !finishedAt || Date.parse(finishedAt) > Date.parse(reconciledAt ?? '');
}

function stateOf(application: Application | undefined): string {
  if (application === undefined) return 'the server has not answered';
  const { sync, health, operationState } = application.status ?? {};
  const states = [sync?.status || 'not compared yet', health?.status || 'health unknown'];
  if (operationState?.phase && operationState.phase !== 'Succeeded')
    states.push(`${operationState.phase}: ${operationState.message ?? ''}`);
  return states.join(', ');
}
