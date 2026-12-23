/** `/extensions/<name>/…`: passes requests of the user interface on to the services of proxy extensions. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Application, ApplicationDestination } from '../../api/types.ts';
import { projectOf } from '../../application/index.ts';
import { type Claims, groupsOf, userIdentifier, usernameOf } from '../../auth/index.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { isDestinationPermitted, isDnsLabel, isDnsSubdomain, rbacName } from '../../project/index.ts';
import { respondText } from '../../rpc/index.ts';
import { rawPath } from '../../rpc/url.ts';
import type { ServerSettings } from '../../settings/index.ts';
import type { ServerContext } from '../context.ts';
import type { ServerMetrics } from '../metrics.ts';
import { Backend } from './backend.ts';
import { type ExtensionConfig, readExtensions } from './config.ts';

/** The parts of the server that {@link ExtensionServer} uses. */
export type ExtensionContext = Pick<
  ServerContext,
  'access' | 'applications' | 'database' | 'logger' | 'namespace' | 'projects' | 'settings'
>;

/** Where an application is, as the headers of a request say. */
interface Subject {
  readonly namespace: string;
  readonly name: string;
  readonly project: string;
}

/** The services of an extension, by {@link keyOf} for the application's cluster. */
type Extension = ReadonlyMap<string, Backend>;

const keyOf = (name = '', server = ''): string => JSON.stringify([name, server]);

/** Answers the requests below `/extensions/`. */
export class ExtensionServer implements Disposable {
  readonly #context: ExtensionContext;
  readonly #metrics: Pick<ServerMetrics, 'extensionRequest'> | undefined;
  #extensions: ReadonlyMap<string, Extension> = new Map();
  /** What the extensions were made from. */
  #settings: ServerSettings | undefined;
  #configured = '[]';

  constructor(context: ExtensionContext, metrics?: Pick<ServerMetrics, 'extensionRequest'>) {
    this.#context = context;
    this.#metrics = metrics;
    this.#update();
  }

  /** Answers a request of a user with the given claims. Resolves when everything has been sent. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    claims: Claims | undefined,
  ): Promise<void> {
    const { logger } = this.#context;
    const path = plainPath(rawPath(request));
    const [, , name = ''] = path.split('/', 3);
    if (name === '') return respondText(response, 400, 'Invalid URL: extension name must be provided');
    let subject: Subject;
    try {
      subject = subjectOf(request);
    } catch (error) {
      return respondText(response, 400, `Invalid headers: ${errorMessage(error)}`);
    }
    let application: Application;
    try {
      application = await this.#authorize(claims, subject, name);
    } catch (error) {
      logger.info(`unauthorized extension request: ${errorMessage(error)}`);
      return respondText(response, 401, 'Unauthorized extension request');
    }
    this.#update();
    const extension = this.#extensions.get(name);
    if (extension === undefined) {
      logger.warn('proxy extension warning: attempt to call unregistered extension', { extension: name });
      return respondText(response, 404, 'Extension not found');
    }
    const backend = backendFor(extension, application.spec.destination);
    if (backend === undefined) {
      logger.error(`findProxy error: no proxy found for extension "${name}"`);
      return respondText(response, 400, 'invalid extension');
    }

    const identity = this.#identityOf(claims, subject, application);
    const target = escapePath(path.slice(`/extensions/${name}`.length));
    logger.info('sending proxy extension request', {
      ...Object.fromEntries(identity),
      extension: name,
      path: target,
    });
    const start = performance.now();
    const status = await backend.forward(request, response, { path: target + query(request), identity });
    this.#metrics?.extensionRequest(name, status, performance.now() - start);
  }

  /** Closes all connections to services, also those that are in use. */
  close(): void {
    for (const backend of backendsIn(this.#extensions)) backend.close();
    this.#extensions = new Map();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** Reads the configuration again after a change of the settings. A wrong one leaves everything as it is. */
  #update(): void {
    const { settings, logger } = this.#context;
    let extensions: ExtensionConfig[];
    try {
      const current = settings.getSettings();
      if (current === this.#settings) return;
      this.#settings = current;
      extensions = readExtensions(current.extensionConfig, current.secrets, logger);
      const configured = JSON.stringify(extensions);
      if (configured === this.#configured) return;
      const previous = this.#extensions;
      this.#extensions = new Map(extensions.map((extension) => [extension.name, this.#open(extension)]));
      this.#configured = configured;
      for (const backend of backendsIn(previous)) backend.retire();
      logger.info('extensions configs updated successfully');
    } catch (error) {
      logger.error(`error updating extensions configs: ${errorMessage(error)}`);
    }
  }

  #open({ name, services, limits }: ExtensionConfig): Extension {
    const backends = new Map<string, Backend>();
    for (const service of services) {
      const { cluster } = service;
      const backend = new Backend(service, limits, this.#context.logger);
      const keys =
        services.length === 1 || cluster === undefined
          ? [keyOf()]
          : new Set([
              ...(cluster.name === '' ? [] : [keyOf(cluster.name)]),
              ...(cluster.server === '' ? [] : [keyOf('', cluster.server)]),
              keyOf(cluster.name, cluster.server),
            ]);
      for (const key of keys) {
        if (backends.has(key))
          throw new ArgoError('CONFIG_INVALID', `duplicated proxy configuration found for extension ${name}`);
        backends.set(key, backend);
      }
    }
    return backends;
  }

  /**
   * Checks that the user may see the application and call the extension, and that the project may use the cluster.
   * Returns the application.
   */
  async #authorize(
    claims: Claims | undefined,
    { namespace, name, project }: Subject,
    extension: string,
  ): Promise<Application> {
    const { access, applications, database, projects, namespace: home } = this.#context;
    access.require({ claims }, 'applications', 'get', rbacName(home, project, namespace, name));
    access.require({ claims }, 'extensions', 'invoke', extension);
    const denied = (message: string): ArgoError => new ArgoError('PERMISSION_DENIED', message);

    // Not before, because the message in the log would come sooner for applications that do not exist.
    const application = applications.get(`${namespace}/${name}`);
    if (application === undefined) throw denied('error getting application: not found');
    if (projectOf(application) !== project)
      throw denied('project mismatch provided in the "Argocd-Project-Name" header');
    const appProject = projects.get(`${home}/${project}`);
    if (appProject === undefined) throw denied('error getting project: not found');
    const { destination } = application.spec;
    const cluster = await database.getDestinationCluster(destination);
    const isPermitted = isDestinationPermitted(appProject, cluster, destination.namespace ?? '', (other) =>
      database.getProjectClusters(other),
    );
    if (!isPermitted)
      throw denied(
        'the provided project is not allowed to access the cluster configured in the Application destination',
      );
    return application;
  }

  /** The headers that tell the service who asks, and about what. Those without a value are not sent. */
  #identityOf(
    claims: Claims | undefined,
    { namespace, name, project }: Subject,
    { spec: { destination } }: Application,
  ): ReadonlyMap<string, string> {
    const groups = claims === undefined ? [] : groupsOf(claims, this.#context.access.scopes);
    return new Map([
      ['argocd-namespace', this.#context.namespace],
      ['argocd-application-name', `${namespace}:${name}`],
      ['argocd-project-name', project],
      ['argocd-target-cluster-name', destination.name ?? ''],
      ['argocd-target-cluster-url', destination.server ?? ''],
      ['argocd-user-id', userIdentifier(claims)],
      ['argocd-username', usernameOf(claims)],
      ['argocd-user-groups', groups.join(',')],
    ]);
  }
}

const backendsIn = (extensions: ReadonlyMap<string, Extension>): Set<Backend> =>
  new Set([...extensions.values()].flatMap((extension) => [...extension.values()]));

/** The only service of an extension, or the one for a cluster. */
const backendFor = (extension: Extension, { name, server }: ApplicationDestination): Backend | undefined =>
  extension.get(keyOf()) ?? extension.get(keyOf(name, server));

/** Reads the headers that say which application a request is about. Throws INVALID_ARGUMENT. */
function subjectOf({ headersDistinct }: IncomingMessage): Subject {
  const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
  const read = (header: string): string => {
    const value = headersDistinct[header.toLowerCase()]?.[0] ?? '';
    if (value === '') throw invalid(`header "${header}" must be provided`);
    return value;
  };
  const parts = read('Argocd-Application-Name').split(':');
  const [namespace = '', name = ''] = parts;
  if (parts.length !== 2)
    throw invalid(
      'error getting app details: invalid value for "Argocd-Application-Name" header: expected format: <namespace>:<app-name>',
    );
  if (!isDnsLabel(namespace)) throw invalid('invalid value for namespace');
  if (!isDnsSubdomain(name)) throw invalid('invalid value for application name');
  const project = read('Argocd-Project-Name');
  if (!isDnsSubdomain(project)) throw invalid('invalid value for project name');
  return { namespace, name, project };
}

/** A path without escapes, one character for each byte. */
const plainPath = (path: string): string =>
  path.replace(/%([0-9a-fA-F]{2})/g, (_, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)));

/** Escapes what a path needs, as the original does: an escaped slash becomes an ordinary one. */
const escapePath = (path: string): string =>
  path === ''
    ? '/'
    : path.replace(
        /[^\w\-.~$&+,/:;=@]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
      );

/**
 * The query of a request with its question mark. Parameters that programs read in different ways are left out, so that
 * nobody can hide one from us that the service sees.
 */
function query({ url = '' }: IncomingMessage): string {
  const start = url.indexOf('?');
  if (start < 0) return '';
  const parameters = url.slice(start + 1).split('&');
  return `?${parameters.filter((text) => !/;|%(?![0-9a-fA-F]{2})/.test(text)).join('&')}`;
}
