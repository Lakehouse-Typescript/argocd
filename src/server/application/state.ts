/** What the controller has found out about applications: their resource trees, and how resources differ. */
import type {
  Application,
  ApplicationTree,
  AppProject,
  Cluster,
  HealthStatus,
  ResourceDiff,
  ResourceNode,
} from '../../api/types.ts';
import { formatConditions, instanceName } from '../../application/index.ts';
import { ArgoError } from '../../errors.ts';
import { keyText } from '../../kube/types.ts';
import { deriveServiceAccountToImpersonate } from '../../project/index.ts';
import type { ClusterAccess } from '../cluster-clients.ts';
import { type ApplicationContext, invalid, step, type User } from './context.ts';

/** Refreshes an application and waits until the controller is done. */
type Refresh = (application: Application, call: User) => Promise<unknown>;

/** Reads what the controller has stored. */
export class ApplicationStates {
  readonly #context: ApplicationContext;
  readonly #refresh: Refresh;

  constructor(context: ApplicationContext, refresh: Refresh) {
    this.#context = context;
    this.#refresh = refresh;
  }

  #nameOf(application: Application): string {
    return instanceName(application, this.#context.namespace);
  }

  /** The resources that belong to an application, and those that they own. */
  tree(application: Application, call: User): Promise<ApplicationTree> {
    return step('error getting cached app resource tree', () =>
      this.#loaded(application, call, (name) => this.#context.appState.getResourcesTree(name)),
    );
  }

  /** The wanted and the live state of each resource of an application. */
  managedResources(application: Application, call: User): Promise<ResourceDiff[]> {
    return this.#loaded(application, call, (name) => this.#context.appState.getManagedResources(name));
  }

  /** Nothing is stored for new applications, or when the cache was emptied. A refresh changes that. */
  async #loaded<T>(
    application: Application,
    call: User,
    load: (instanceName: string) => Promise<T | undefined>,
  ): Promise<T> {
    const name = this.#nameOf(application);
    const known = await load(name);
    if (known !== undefined) return known;
    const errors = (application.status?.conditions ?? []).filter(({ type }) =>
      ['ComparisonError', 'InvalidSpecError'].includes(type),
    );
    if (errors.length > 0) throw invalid(formatConditions(errors));
    await step('error getting application by query', () => this.#refresh(application, call));
    const loaded = await load(name);
    if (loaded === undefined) throw new ArgoError('INTERNAL', 'cache: key is missing');
    return loaded;
  }

  /** Adds the health of the resources, which the controller may keep in the tree only. */
  async withHealth(application: Application): Promise<Application> {
    const { status } = application;
    if (status?.resourceHealthSource !== 'appTree' || !status.resources) return application;
    const tree = await this.#context.appState
      .getResourcesTree(this.#nameOf(application))
      .catch(() => undefined);
    if (tree === undefined) return application;
    const healthByKey = new Map<string, HealthStatus>();
    for (const node of tree.nodes ?? []) {
      const health = node.health ?? (isMissing(node) ? MISSING : undefined);
      if (health !== undefined) healthByKey.set(keyOf(node), health);
    }
    const resources = status.resources.map(({ health: _, ...resource }) => {
      const health = healthByKey.get(keyOf(resource));
      return { ...resource, ...(health && { health }) };
    });
    return { ...application, status: { ...status, resources } };
  }
}

const MISSING: HealthStatus = { status: 'Missing', message: 'Resource has not been created' };

const isMissing = ({ resourceVersion, uid, createdAt }: ResourceNode): boolean =>
  !resourceVersion && !uid && !createdAt;

const keyOf = (resource: Pick<ResourceNode, 'group' | 'kind' | 'namespace' | 'name'>): string => {
  const { group = '', kind = '', namespace = '', name = '' } = resource;
  return keyText({ group, kind, namespace, name });
};

/** The cluster that an application is deployed to. */
export interface Destination {
  readonly cluster: Cluster;
  /** Acts as the service account that the project names for the destination, if the settings want that. */
  readonly access: ClusterAccess;
}

/** Connects to the cluster of an application. */
export const destinationOf = (
  { clusters, database, logger, settings }: ApplicationContext,
  application: Application,
  project: AppProject,
): Promise<Destination> =>
  step('error getting application cluster config', async () => {
    const { destination } = application.spec;
    const cluster = await step('error validating destination', () =>
      database.getDestinationCluster(destination),
    );
    const access = await step('error getting cluster REST config', () => clusters.get(cluster));
    if (!settings.isImpersonationEnabled()) return { cluster, access };
    const account = await step('error deriving service account to impersonate', () =>
      deriveServiceAccountToImpersonate(project, application, cluster),
    );
    if (account !== '') return { cluster, access: clusters.get(cluster, account) };
    const { namespace = '' } = destination;
    const text = `no matching service account found for destination server ${cluster.server} and namespace ${namespace}`;
    if (settings.isImpersonationEnforced()) throw invalid(text);
    logger.info(`${text}, falling back to controller service account`);
    return { cluster, access };
  });
