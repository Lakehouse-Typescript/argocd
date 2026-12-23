/** `cluster.ClusterService`: the clusters that applications are deployed to. */
import type { Cluster, ClusterList } from '../api/types.ts';
import type { KubeClient } from '../cluster/client.ts';
import { Discovery } from '../cluster/discovery.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import type { ClusterService, messages, ServerCall, ServerExtra } from '../rpc/index.ts';
import { unescapeQuery } from '../rpc/url.ts';
import { causeText, StatusError, sanitizedCluster, wrapCause } from '../settings/index.ts';
import { permissionDenied, type ServerContext, scopedObject } from './context.ts';
import { createTokenSecret, ownerOfToken, removeOldToken } from './service-account-token.ts';
import { isSameSpec, specIsDifferent } from './spec-difference.ts';

type Context = Pick<ServerContext, 'access' | 'appState' | 'clusters' | 'database' | 'logger' | 'now'>;

/** Which clusters a request is about. An empty text stands for all. */
interface Selection {
  readonly server: string;
  readonly name: string;
}

/** The fields that an update can be limited to. */
const FIELDS = [
  'name',
  'namespaces',
  'config',
  'shard',
  'clusterResources',
  'labels',
  'annotations',
  'project',
] as const satisfies readonly (keyof Cluster)[];

const objectOf = ({ project, server }: Pick<Cluster, 'project' | 'server'>): string =>
  scopedObject(project, server);

/** Implements the service. */
export class ClusterServer implements ClusterService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  async list(query: messages.ClusterQuery, call: ServerCall): Promise<ClusterList> {
    const { access, database } = this.#context;
    const { id, name = '', server = '' } = query;
    const selections = [...(id ? [selectionOf({ id })] : []), { name, server: '' }, { name: '', server }];
    const selected = selections.reduce(firstMatch, database.clusters.list());
    const visible = selected.filter((cluster) => access.allows(call, 'clusters', 'get', objectOf(cluster)));
    return { metadata: {}, items: await Promise.all(visible.map((cluster) => this.#toAnswer(cluster))) };
  }

  async create(
    { cluster, upsert = false }: messages.ClusterCreateRequest,
    call: ServerCall,
  ): Promise<Cluster> {
    const { access, database } = this.#context;
    if (cluster === undefined) throw missingPayload();
    access.require(call, 'clusters', 'create', objectOf(cluster));
    const client = this.#connect(cluster, 'error getting REST config');
    const serverVersion = await versionOf(client, 'error getting server version', call.signal);
    let stored: Cluster;
    try {
      stored = await database.clusters.create(cluster, call.signal);
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw wrapCause('error creating cluster', error);
      stored = this.#existing(cluster.server);
      if (!isEqual(stored, cluster)) {
        if (upsert) return this.update({ cluster }, call);
        throw specIsDifferent('cluster', 'v1alpha1.Cluster', stored, cluster);
      }
    }
    await this.#rememberVersion(cluster.server, serverVersion);
    return this.#toAnswer(stored);
  }

  #existing(server: string): Cluster {
    try {
      return this.#context.database.clusters.get(server);
    } catch (error) {
      throw new StatusError('Internal', `unable to check existing cluster details: ${causeText(error)}`);
    }
  }

  async get(query: messages.ClusterQuery, call: ServerCall): Promise<Cluster> {
    return this.#toAnswer(this.#find(query, 'get', call));
  }

  async update(
    { cluster: wanted, updatedFields = [], id }: messages.ClusterUpdateRequest,
    call: ServerCall,
  ): Promise<Cluster> {
    const { access } = this.#context;
    if (wanted === undefined) throw missingPayload();
    const { server, name } = wanted;
    const existing = this.#find({ server, name, ...(id && { id }) }, 'update', call);
    const isMoved = updatedFields.length === 0 || updatedFields.includes('project');
    const target = scopedObject(wanted.project, existing.server);
    if (isMoved && !access.allows(call, 'clusters', 'update', target)) throw permissionDenied();

    const cluster = updatedFields.length === 0 ? wanted : withFields(existing, wanted, updatedFields);
    const client = this.#connect(cluster, 'failed to get REST config for cluster');
    // Nobody shall store a configuration that does not work.
    const serverVersion = await versionOf(client, 'failed to get server version', call.signal);
    const stored = await this.#store(cluster, call.signal);
    await this.#rememberVersion(stored.server, serverVersion);
    return this.#toAnswer(stored);
  }

  async delete(query: messages.ClusterQuery, call: ServerCall): Promise<messages.ClusterResponse> {
    for (const cluster of this.#select(query)) {
      this.#requireOrDeny(call, 'delete', cluster);
      await this.#context.database.clusters.delete(cluster.server, call.signal);
    }
    return {};
  }

  async rotateAuth(query: messages.ClusterQuery, call: ServerCall): Promise<messages.ClusterResponse> {
    const clusters = this.#select(query);
    for (const cluster of clusters) this.#requireOrDeny(call, 'update', cluster);
    for (const cluster of clusters) await this.#rotate(cluster, call.signal);
    return {};
  }

  /** Gives a cluster a new token, and deletes the old one once the new one works. */
  async #rotate(cluster: Cluster, signal: AbortSignal): Promise<void> {
    const logger = this.#context.logger.with({ cluster: cluster.server });
    logger.info('Rotating auth');
    const { bearerToken = '' } = cluster.config;
    if (bearerToken === '')
      throw new StatusError(
        'InvalidArgument',
        `Cluster '${cluster.server}' does not use bearer token authentication`,
      );
    const owner = ownerOfToken(bearerToken);
    const client = this.#connect(cluster, 'failed to get REST config for cluster');
    try {
      const secret = await createTokenSecret(client, owner, signal).catch((error: unknown) => {
        throw wrapCause('failed to generate new cluster manager secret', error);
      });
      const changed = withToken(cluster, secret.token);
      const newClient = this.#connect(changed, 'failed to get REST config for cluster');
      const serverVersion = await versionOf(newClient, 'failed to get server version', signal);
      await this.#store(changed, signal);
      await this.#rememberVersion(cluster.server, serverVersion);
      await removeOldToken(client, owner, secret.name, signal).catch((error: unknown) => {
        throw wrapCause('failed to rotate service account secrets', error);
      });
      logger.info(`Rotated auth (old: ${owner.secretName}, new: ${secret.name})`);
    } finally {
      client.close();
    }
  }

  async invalidateCache(query: messages.ClusterQuery, call: ServerCall): Promise<Cluster> {
    const cluster = this.#find(query, 'update', call);
    const refreshRequestedAt = this.#nowText();
    return this.#toAnswer(await this.#store({ ...cluster, refreshRequestedAt }, call.signal));
  }

  /**
   * The clusters of a request: a name can stand for more than one. When there is none, the answer is the same as for
   * one that the user has no access to.
   */
  #select(query: messages.ClusterQuery): Cluster[] {
    const { clusters } = this.#context.database;
    const found: Cluster[] = [];
    try {
      const { server, name } = selectionOf(query);
      if (server !== '') found.push(clusters.get(server));
      else if (name !== '') found.push(...clusters.list().filter((cluster) => cluster.name === name));
    } catch (error) {
      this.#context.logger.debug(`failed to get cluster: ${errorMessage(error)}`);
    }
    if (found.length === 0) throw permissionDenied();
    return found;
  }

  #find(query: messages.ClusterQuery, action: string, call: ServerCall): Cluster {
    const [cluster] = this.#select(query);
    if (cluster === undefined) throw permissionDenied();
    this.#requireOrDeny(call, action, cluster);
    return cluster;
  }

  #requireOrDeny(call: ServerCall, action: string, cluster: Pick<Cluster, 'project' | 'server'>): void {
    const { access, logger } = this.#context;
    try {
      access.require(call, 'clusters', action, objectOf(cluster));
    } catch (error) {
      logger.warn(`encountered permissions issue while processing request: ${errorMessage(error)}`, {
        cluster: cluster.server,
      });
      throw permissionDenied();
    }
  }

  #connect(cluster: Cluster, problem: string): KubeClient {
    try {
      return this.#context.clusters.connect(cluster);
    } catch (error) {
      throw wrapCause(`${problem}: unable to apply K8s REST config defaults`, error);
    }
  }

  async #store(cluster: Cluster, signal: AbortSignal): Promise<Cluster> {
    try {
      return await this.#context.database.clusters.update(cluster, signal);
    } catch (error) {
      throw wrapCause('failed to update cluster in database', error);
    }
  }

  #nowText(): string {
    return `${new Date(this.#context.now()).toISOString().slice(0, 19)}Z`;
  }

  async #rememberVersion(server: string, serverVersion: string): Promise<void> {
    await this.#context.appState.setClusterInfo(server, {
      connectionState: { status: 'Successful', message: '', attemptedAt: this.#nowText() },
      serverVersion,
      cacheInfo: {},
      applicationsCount: 0,
    });
  }

  /** The cluster without its credentials, with what the controller knows about it. */
  async #toAnswer(cluster: Cluster): Promise<Cluster> {
    const visible = sanitizedCluster(cluster);
    const known = await this.#context.appState.getClusterInfo(cluster.server).catch(() => undefined);
    const info = known ?? visible.info;
    if (info === undefined) return visible;
    const { serverVersion, connectionState } = info;
    // Older clients look for these two outside of `info`.
    return {
      ...visible,
      info,
      ...(serverVersion !== undefined && { serverVersion }),
      ...(connectionState && { connectionState }),
    };
  }
}

const missingPayload = (): StatusError => new StatusError('InvalidArgument', 'missing payload in request');

function selectionOf({ id, server = '', name = '' }: messages.ClusterQuery): Selection {
  if (id === undefined) return { server, name };
  const { type = '', value = '' } = id;
  if (type === 'name') return { server: '', name: value };
  if (type !== 'name_escaped') return { server: value, name: '' };
  try {
    return { server: '', name: unescapeQuery(value) };
  } catch (error) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `error filtering clusters by id: failed to unescape cluster name: ${errorMessage(error)}`,
    );
  }
}

/** The first cluster that fits; an empty selection leaves all. */
function firstMatch(clusters: Cluster[], { server, name }: Selection): Cluster[] {
  if (server === '' && name === '') return clusters;
  const match = clusters.find((cluster) => (name === '' ? cluster.server === server : cluster.name === name));
  return match === undefined ? [] : [match];
}

/** Asks a cluster for its version, which also shows that the connection works. Closes the client. */
async function versionOf(client: KubeClient, problem: string, signal: AbortSignal): Promise<string> {
  try {
    return await new Discovery(client).kubeVersion(signal);
  } catch (error) {
    throw wrapCause(problem, error);
  } finally {
    client.close();
  }
}

/** True when creating the second cluster would change nothing of the first. The project does not count. */
function isEqual(a: Cluster, b: Cluster): boolean {
  const specOf = ({
    server,
    name,
    namespaces,
    shard,
    clusterResources,
    annotations,
    labels,
    config,
  }: Cluster) => ({
    server,
    name,
    config,
    ...(namespaces && { namespaces: [namespaces.join(',')] }),
    ...(clusterResources && { clusterResources }),
    ...(annotations && { annotations }),
    ...(labels && { labels }),
    shard: shard ?? -1,
  });
  return isSameSpec('v1alpha1.Cluster', specOf(a), specOf(b));
}

function withFields(existing: Cluster, wanted: Cluster, names: readonly string[]): Cluster {
  const fields = FIELDS.filter((field) => names.includes(field));
  const kept = Object.entries(existing).filter(([name]) => !fields.some((field) => field === name));
  const taken = fields.map((field) => [field, wanted[field]]).filter(([, value]) => value !== undefined);
  return { ...existing, ...Object.fromEntries([...kept, ...taken]) };
}

/** The cluster with another token, and without a client certificate that would be used instead. */
function withToken(cluster: Cluster, bearerToken: string): Cluster {
  const { certData: _certData, keyData: _keyData, ...tlsClientConfig } = cluster.config.tlsClientConfig;
  return { ...cluster, config: { ...cluster.config, bearerToken, tlsClientConfig } };
}
