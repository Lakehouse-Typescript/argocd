/** `/terminal`: shells in the containers of applications, for the user interface. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type WebSocket, WebSocketServer } from 'ws';
import type { ApplicationTree } from '../../api/types.ts';
import { projectOf } from '../../application/index.ts';
import { type Claims, cookiesOf, joinCookies, TOKEN_COOKIE, usernameOf } from '../../auth/index.ts';
import type { KubeClient } from '../../cluster/client.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { getArray, getPath, getString } from '../../json/index.ts';
import type { KubernetesObject } from '../../kube/types.ts';
import {
  isDnsLabel,
  isDnsSubdomain,
  isNamespaceEnabled,
  namespaceNotPermittedError,
  rbacName,
} from '../../project/index.ts';
import { hijack, isUpgrade, respondText } from '../../rpc/index.ts';
import { causeText } from '../../settings/index.ts';
import type { ServerContext } from '../context.ts';
import type { ApplicationContext, User } from './context.ts';
import type { ApplicationServer } from './index.ts';
import { type Standing, TerminalSession } from './terminal-session.ts';

/** Options of {@link TerminalServer}. */
export interface TerminalServerOptions {
  readonly applications: Pick<ApplicationServer, 'treeOf'>;
}

const PODS = { group: '', version: 'v1', name: 'pods', namespaced: true };

/** An error with the status and the text of the answer. */
class RefusedError extends ArgoError {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super('FAILED_PRECONDITION', message, options);
    this.status = status;
  }
}

/** Where a user wants to work. */
interface Place {
  readonly pod: string;
  readonly container: string;
  readonly namespace: string;
  readonly name: string;
  readonly project: string;
  readonly appNamespace: string;
  /** The wanted shell, which may be any text. */
  readonly shell: string;
}

/** Reads the place from the query of a request. */
function placeOf({ url = '' }: IncomingMessage): Place {
  const start = url.indexOf('?');
  const query = new URLSearchParams(start < 0 ? '' : url.slice(start));
  const get = (key: string): string => query.get(key) ?? '';
  const place = {
    pod: get('pod'),
    container: get('container'),
    namespace: get('namespace'),
    name: get('appName'),
    project: get('projectName'),
    appNamespace: get('appNamespace'),
    shell: get('shell'),
  };
  const { pod, container, namespace, name, project, appNamespace } = place;
  if ([pod, container, name, project, namespace].includes(''))
    throw new RefusedError(400, 'Missing required parameters');
  const rules: [boolean, string][] = [
    [isDnsSubdomain(pod), 'Pod'],
    [isDnsLabel(container), 'Container'],
    [isDnsSubdomain(name), 'App'],
    [isDnsSubdomain(project), 'Project'],
    [isDnsLabel(namespace), 'Namespace'],
    [isDnsLabel(appNamespace), 'App namespace'],
  ];
  for (const [isValid, what] of rules) if (!isValid) throw new RefusedError(400, `${what} name is not valid`);
  return place;
}

/** True when a container, or one that prepares the pod, is running. */
export function isContainerRunning(pod: object, container: string): boolean {
  const isRunning = (kind: string): boolean => {
    const status = getArray(pod, 'status', kind).find((item) => getString(item, 'name') === container);
    return Boolean(getPath(status, 'state', 'running'));
  };
  return isRunning('containerStatuses') || isRunning('initContainerStatuses');
}

/** True when the pod belongs to the application and exists. */
export const hasPod = ({ nodes = [] }: ApplicationTree, name: string, namespace: string): boolean =>
  (nodes ?? []).some(
    (node) =>
      node.kind === 'Pod' &&
      !node.group &&
      Boolean(node.uid) &&
      node.name === name &&
      node.namespace === namespace,
  );

/** Answers `/terminal`. Close it before the server, because its connections would keep the server waiting. */
export class TerminalServer implements AsyncDisposable {
  readonly #context: ApplicationContext & Pick<ServerContext, 'sessions'>;
  readonly #options: TerminalServerOptions;
  readonly #sessions = new Map<TerminalSession, Promise<void>>();
  readonly #upgrades = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    clientTracking: false,
    maxPayload: 1 << 20,
  });

  constructor(context: ApplicationContext & Pick<ServerContext, 'sessions'>, options: TerminalServerOptions) {
    this.#context = context;
    this.#options = options;
  }

  /** Answers a request with the given claims, `undefined` with `disableAuth`. Resolves when the session is over. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    claims: Claims | undefined,
  ): Promise<void> {
    if (!this.#context.settings.getSettings().execEnabled) {
      response.writeHead(404).end();
      return;
    }
    const gone = new AbortController();
    const onGone = (): void => gone.abort();
    request.socket.once('close', onGone);
    try {
      const place = placeOf(request);
      const client = await this.#clientFor(place, { claims, signal: gone.signal });
      if (!isUpgrade(response)) throw new RefusedError(400, 'Bad Request\nFailed to start terminal session');
      const socket = await this.#upgrade(request, response);
      if (socket !== undefined) await this.#serve(socket, place, client, request, claims);
    } catch (error) {
      if (!(error instanceof RefusedError)) throw error;
      if (!gone.signal.aborted) respondText(response, error.status, error.message);
    } finally {
      request.socket.off('close', onGone);
    }
  }

  /** Checks that the user may work in the container and that it is running. */
  async #clientFor(place: Place, user: User): Promise<KubeClient> {
    const { access, applications, applicationNamespaces, clusters, database, logger } = this.#context;
    const { appNamespace, name, project, pod, container, namespace } = place;
    if (!isNamespaceEnabled(appNamespace, this.#context.namespace, applicationNamespaces))
      throw new RefusedError(403, namespaceNotPermittedError(appNamespace).message);
    const object = this.#objectOf(place);
    try {
      access.require(user, 'applications', 'get', object);
      access.require(user, 'exec', 'create', object);
    } catch (error) {
      throw new RefusedError(401, causeText(error), { cause: error });
    }

    const log = logger.with({ application: name, userName: usernameOf(user.claims), container, namespace });
    const application = applications.get(`${appNamespace}/${name}`);
    if (application === undefined) throw new RefusedError(404, 'App not found');
    if (projectOf(application) !== project) {
      log.warn(`The wrong project (${quote(project)}) was specified for the app ${quote(name)}`);
      throw new RefusedError(400, 'The wrong project was specified for the app');
    }
    let client: KubeClient;
    try {
      ({ client } = clusters.get(await database.getDestinationCluster(application.spec.destination)));
    } catch (error) {
      throw new RefusedError(400, 'Cannot get raw cluster config', { cause: error });
    }
    let tree: ApplicationTree;
    try {
      tree = await this.#options.applications.treeOf(application, user);
    } catch (error) {
      throw new RefusedError(500, causeText(error), { cause: error });
    }
    if (!hasPod(tree, pod, namespace)) throw new RefusedError(400, "Pod doesn't belong to specified app");
    let found: KubernetesObject;
    try {
      found = await client.get(PODS, pod, { namespace, signal: user.signal });
    } catch (error) {
      log.error(`error retrieving pod: ${errorMessage(error)}`);
      throw new RefusedError(400, 'Cannot find pod', { cause: error });
    }
    if (!isContainerRunning(found, container)) throw new RefusedError(400, 'container find running');
    log.info('terminal session starting', { podName: pod, project, appNamespace });
    return client;
  }

  #objectOf({ project, appNamespace, name }: Place): string {
    return rbacName(this.#context.namespace, project, appNamespace, name);
  }

  /** Resolves with `undefined` when the client is gone or did not ask correctly. */
  #upgrade(request: IncomingMessage, response: ServerResponse): Promise<WebSocket | undefined> {
    const { socket, head } = hijack(response);
    return new Promise((resolve) => {
      socket.once('close', () => resolve(undefined));
      if (socket.destroyed) resolve(undefined);
      else this.#upgrades.handleUpgrade(request, socket, head, resolve);
    });
  }

  async #serve(
    socket: WebSocket,
    { shell, ...place }: Place,
    client: KubeClient,
    request: IncomingMessage,
    claims: Claims | undefined,
  ): Promise<void> {
    const { pod, container, namespace } = place;
    const { execShells } = this.#context.settings.getSettings();
    const session = new TerminalSession({
      socket,
      check: () => this.#standingOf(request, claims, this.#objectOf({ ...place, shell })),
      start: (command, signal) =>
        client.exec(namespace, pod, { container, command: [command], stdin: true, tty: true, signal }),
    });
    const work = session.run(execShells.includes(shell) ? [shell] : execShells);
    this.#sessions.set(session, work);
    try {
      await work;
    } catch (error) {
      const fields = { application: place.name, podName: pod, container, namespace };
      this.#context.logger.warn(`Failed to exec container: ${errorMessage(error)}`, fields);
    } finally {
      this.#sessions.delete(session);
    }
  }

  /** Tokens can be revoked and rights taken away while somebody works. */
  async #standingOf(request: IncomingMessage, claims: Claims | undefined, object: string): Promise<Standing> {
    // Without claims there is no token either: the server does not ask for one.
    if (claims === undefined) return 'valid';
    const { access, sessions } = this.#context;
    const { renewedToken } = await sessions.verify(joinCookies(TOKEN_COOKIE, cookiesOf(request)));
    if (!access.allows({ claims }, 'applications', 'get', object)) return 'denied';
    if (!access.allows({ claims }, 'exec', 'create', object)) return 'denied';
    return renewedToken === undefined ? 'valid' : 'renewed';
  }

  /** Ends all sessions. */
  async close(): Promise<void> {
    for (const session of this.#sessions.keys()) session.end();
    await Promise.allSettled(this.#sessions.values());
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
