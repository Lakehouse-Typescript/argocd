/** From the destination of an application to a cluster, and to the service account that deploys to it. */
import type { Application, ApplicationDestination, AppProject, Cluster } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { matchGlobStrict } from '../glob/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { wrapCause } from '../settings/status-error.ts';
import { isValidServiceAccount } from './validate.ts';

/** Finds clusters without a request to the API server. */
export interface ClusterGetter {
  /** The cluster with a server URL. Throws NOT_FOUND. */
  getCluster(server: string): Cluster;
  /** Server URLs of all clusters with a name. */
  getClusterServersByName(name: string): readonly string[];
}

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** The server URL of a destination. Throws when it names no cluster, or more than one. */
export function getDestinationServer(destination: ApplicationDestination, clusters: ClusterGetter): string {
  const { name = '', server = '' } = destination;
  if (name !== '' && server !== '')
    throw invalid(`application destination can't have both name and server defined: ${name} ${server}`);
  if (server !== '') return trimSlashes(server);
  if (name === '') throw invalid('Destination server missing from app spec');
  let servers: readonly string[];
  try {
    servers = clusters.getClusterServersByName(name);
  } catch (error) {
    throw wrapCause(`error getting cluster by name ${quote(name)}`, error);
  }
  const [first] = servers;
  if (first === undefined) throw new ArgoError('NOT_FOUND', `there are no clusters with this name: ${name}`);
  if (servers.length > 1)
    throw invalid(`there are ${servers.length} clusters with the same name: [${servers.join(' ')}]`);
  return first;
}

/** A URL without the slashes at its end; the form in which clusters are stored. */
export function trimSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === '/') end--;
  return url.slice(0, end);
}

/** The cluster of a destination. Throws when it names no cluster, or more than one. */
export function getDestinationCluster(destination: ApplicationDestination, clusters: ClusterGetter): Cluster {
  const server = getDestinationServer(destination, clusters);
  try {
    return clusters.getCluster(server);
  } catch (error) {
    const context = destination.server
      ? `error getting cluster by server ${quote(destination.server)}`
      : 'error getting cluster by URL';
    throw wrapCause(context, error);
  }
}

function matches(pattern: string, text: string, field: string): boolean {
  try {
    return matchGlobStrict(pattern, text);
  } catch (error) {
    throw wrapCause(`invalid glob pattern for destination ${field}`, error);
  }
}

/**
 * The user to impersonate when syncing an application, `system:serviceaccount:<namespace>:<name>`, from the first
 * entry of `destinationServiceAccounts` that matches the destination. `''` when none does.
 */
export function deriveServiceAccountToImpersonate(
  project: AppProject,
  app: Pick<Application, 'metadata' | 'spec'>,
  cluster: Pick<Cluster, 'server'>,
): string {
  const namespace = app.spec.destination.namespace ?? '';
  for (const item of project.spec.destinationServiceAccounts ?? []) {
    const serverMatches = matches(item.server ?? '', cluster.server, 'server');
    if (!matches(item.namespace ?? '', namespace, 'namespace') || !serverMatches) continue;
    const account = item.defaultServiceAccount ?? '';
    if (!isValidServiceAccount(account))
      throw invalid(`default service account contains invalid chars '${account}'`);
    if (account.includes(':')) return `system:serviceaccount:${account}`;
    return `system:serviceaccount:${namespace || (app.metadata.namespace ?? '')}:${account}`;
  }
  return '';
}
