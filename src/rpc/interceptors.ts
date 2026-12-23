/** Interceptors that every API server needs. */

import { errorMessage } from '../errors.ts';
import { isObject, type JsonObject } from '../json/index.ts';
import type { LogFields, Logger, LogLevel } from '../log.ts';
import { parseConstraint, tryParseVersion } from '../semver/index.ts';
import type { ServerCall } from './call.ts';
import type { Interceptor } from './dispatch.ts';
import { methodType } from './schema.ts';
import { apiServerError, RpcError, Status, statusName, statusOf } from './status.ts';
import { unescapeQuery } from './url.ts';

/** Gives errors of Kubernetes and Git the status that clients expect, see {@link apiServerError}. */
export const mapErrors: Interceptor = async (_call, next) => {
  try {
    return await next();
  } catch (error) {
    throw apiServerError(error);
  }
};

/** Fields with URLs and names of clusters, which can be escaped a second time, by the type of the request. */
const ESCAPED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'repository.RepoQuery': ['repo'],
  'repository.RepoAppsQuery': ['repo'],
  'repository.RepoAppDetailsQuery': ['source', 'repoURL'],
  'repository.RepoUpdateRequest': ['repo', 'repo'],
  'repocreds.RepoCredsQuery': ['url'],
  'repocreds.RepoCredsDeleteRequest': ['url'],
  'cluster.ClusterQuery': ['id', 'value'],
  'cluster.ClusterUpdateRequest': ['id', 'value'],
};

/** Resolves escapes in repository URLs and names of clusters. The REST API passes them on as they are in the path. */
export const unescapeUrls: Interceptor = async (call, next) => {
  const path = ESCAPED_FIELDS[methodType(call.method.path)?.request.id ?? ''] ?? [];
  const owner = path
    .slice(0, -1)
    .reduce<unknown>((value, name) => (isObject(value) ? value[name] : undefined), call.request);
  const name = path.at(-1);
  if (name !== undefined && isObject(owner) && typeof owner[name] === 'string') {
    try {
      owner[name] = unescapeQuery(owner[name]);
    } catch (error) {
      throw new RpcError(Status.Unknown, errorMessage(error));
    }
  }
  return next();
};

/** Refuses the original's command line client when its version does not satisfy a constraint such as `>= 1.4.0`. */
export function requireClient(constraint: string): Interceptor {
  const versions = parseConstraint(constraint);
  return async (call, next) => {
    const agents = (call.metadata.get('user-agent') ?? '').split(/\s+/).filter((agent) => agent !== '');
    if (agents.length === 1 && /^grpc-go\/1\.1[05]\.0$/.test(agents[0] ?? ''))
      throw unsatisfied(versions.toString());
    const agent = agents.find((one) => /^argocd-client\/[^/]*$/.test(one));
    if (agent === undefined) return next();
    const version = tryParseVersion(agent.slice(agent.indexOf('/') + 1).split('-', 1)[0] ?? '');
    if (version === undefined)
      throw new RpcError(Status.InvalidArgument, `could not parse version from user-agent: ${agent}`);
    if (!versions.check(version)) throw unsatisfied(versions.explain(version).join('\n'));
    return next();
  };
}

const unsatisfied = (reason: string): RpcError =>
  new RpcError(Status.FailedPrecondition, `unsatisfied client version constraint: ${reason}`);

const LEVELS: Readonly<Record<number, LogLevel>> = {
  [Status.OK]: 'info',
  [Status.NotFound]: 'info',
  [Status.Canceled]: 'info',
  [Status.AlreadyExists]: 'info',
  [Status.InvalidArgument]: 'info',
  [Status.Unauthenticated]: 'info',
  [Status.DeadlineExceeded]: 'warn',
  [Status.PermissionDenied]: 'warn',
  [Status.ResourceExhausted]: 'warn',
  [Status.FailedPrecondition]: 'warn',
  [Status.Aborted]: 'warn',
  [Status.OutOfRange]: 'warn',
  [Status.Unavailable]: 'warn',
};

/** Time without fractions of a second, as in the original's log. */
const goTime = (time: number): string => `${new Date(time).toISOString().slice(0, 19)}Z`;

/** Logs the start and the end of every call. */
export function logCalls(logger: Logger): Interceptor {
  return async (call, next) => {
    const { method, peer, deadline } = call;
    const start = performance.now();
    const [, service, name] = method.path.split('/');
    const entry = logger.with({
      protocol: 'grpc',
      'grpc.component': 'server',
      'grpc.service': service,
      'grpc.method': name,
      'grpc.method_type': kindOf(call),
      'grpc.start_time': goTime(Date.now()),
      'peer.address': `${peer.address}:${peer.port}`,
      ...(deadline !== undefined && { 'grpc.request.deadline': goTime(deadline) }),
    });
    const time = (): LogFields => ({
      'grpc.time_ms': String(Math.round((performance.now() - start) * 1000) / 1000),
    });
    entry.info('started call', time());
    try {
      const response = await next();
      entry.info('finished call', { 'grpc.code': 'OK', ...time() });
      return response;
    } catch (error) {
      const { code, message } = statusOf(error);
      const text = new RpcError(code, message).message;
      const fields = { 'grpc.code': statusName(code), 'grpc.error': text, ...time() };
      entry[LEVELS[code] ?? 'error']('finished call', fields);
      throw error;
    }
  };
}

function kindOf({ method: { isClientStream, isServerStream } }: ServerCall): string {
  if (isClientStream) return isServerStream ? 'bidi_stream' : 'client_stream';
  return isServerStream ? 'server_stream' : 'unary';
}

/** Methods whose requests have passwords or keys, or are very long. */
const SENSITIVE = new Set([
  '/cluster.ClusterService/Create',
  '/cluster.ClusterService/Update',
  '/session.SessionService/Create',
  '/account.AccountService/UpdatePassword',
  '/gpgkey.GPGKeyService/CreateGnuPGPublicKey',
  '/repository.RepositoryService/Create',
  '/repository.RepositoryService/Update',
  '/repository.RepositoryService/CreateRepository',
  '/repository.RepositoryService/UpdateRepository',
  '/repository.RepositoryService/ValidateAccess',
  '/repocreds.RepoCredsService/CreateRepositoryCredentials',
  '/repocreds.RepoCredsService/UpdateRepositoryCredentials',
  '/repository.RepositoryService/CreateWriteRepository',
  '/repository.RepositoryService/UpdateWriteRepository',
  '/repository.RepositoryService/ValidateWriteAccess',
  '/repocreds.RepoCredsService/CreateWriteRepositoryCredentials',
  '/repocreds.RepoCredsService/UpdateWriteRepositoryCredentials',
  '/application.ApplicationService/PatchResource',
  '/application.ApplicationService/GetManifestsWithFiles',
]);

/** Logs who calls what with which request, without the requests that may hold secrets. Put it after authentication. */
export function logRequests(logger: Logger): Interceptor {
  return async (call, next) => {
    const { path } = call.method;
    if (methodType(path) !== undefined && call.request !== undefined && !SENSITIVE.has(path)) {
      const kind = kindOf(call) === 'unary' ? 'unary' : 'streaming';
      logger.info(`received ${kind} call ${path}`, {
        ...(call.claims !== undefined && { 'grpc.request.claims': withoutGroups(call.claims) }),
        'grpc.request.content': call.request,
      });
    }
    return next();
  };
}

/** The groups of a user can be many. */
const withoutGroups = ({ groups: _, ...claims }: JsonObject): JsonObject => claims;
