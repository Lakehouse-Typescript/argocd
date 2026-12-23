/** Applications and projects of a real cluster. */
import type { Application, AppProject } from '../api/types.ts';
import { isExpired } from '../cluster/api-error.ts';
import type { KubeClient, ResourceType, SelectOptions } from '../cluster/client.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { ApplicationClient } from './client.ts';
import type { StoredObject, StoreEvent } from './store.ts';

const argoType = (name: string): ResourceType => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  namespaced: true,
});
const APPLICATIONS = argoType('applications');
const PROJECTS = argoType('appprojects');

/** Which applications and projects a {@link KubeApplications} is about. */
export interface KubeApplicationsOptions {
  /** Namespace of Argo CD itself, where the projects are. */
  namespace: string;
  /** Follows the applications of all namespaces. */
  allNamespaces?: boolean;
}

/** Reads, changes and follows applications and projects. The caller closes the Kubernetes client. */
export class KubeApplications implements ApplicationClient {
  readonly #client: KubeClient;
  readonly #options: KubeApplicationsOptions;

  constructor(client: KubeClient, options: KubeApplicationsOptions) {
    this.#client = client;
    this.#options = options;
  }

  async get(namespace: string, name: string, signal?: AbortSignal): Promise<Application> {
    return asApplication(await this.#client.get(APPLICATIONS, name, { namespace, signal }));
  }

  async update(application: Application, signal?: AbortSignal): Promise<Application> {
    const { namespace = '' } = application.metadata;
    const object = application as Partial<Application>;
    return asApplication(await this.#client.update(APPLICATIONS, object, { namespace, signal }));
  }

  async patch(
    namespace: string,
    name: string,
    type: 'json' | 'merge',
    patch: unknown,
    signal?: AbortSignal,
  ): Promise<Application> {
    return asApplication(await this.#client.patch(APPLICATIONS, name, type, patch, { namespace, signal }));
  }

  async patchProject(name: string, patch: unknown, signal?: AbortSignal): Promise<AppProject> {
    const { namespace } = this.#options;
    return asProject(await this.#client.patch(PROJECTS, name, 'merge', patch, { namespace, signal }));
  }

  /** Follows the applications, for {@link ResourceStore.follow}. */
  readonly watchApplications = (signal: AbortSignal): AsyncIterable<StoreEvent<Application>> => {
    const { namespace, allNamespaces } = this.#options;
    return watchObjects(this.#client, APPLICATIONS, asApplication, {
      ...(allNamespaces ? {} : { namespace }),
      signal,
    });
  };

  /** Follows the projects, for {@link ResourceStore.follow}. */
  readonly watchProjects = (signal: AbortSignal): AsyncIterable<StoreEvent<AppProject>> => {
    const { namespace } = this.#options;
    return watchObjects(this.#client, PROJECTS, asProject, { namespace, signal });
  };
}

// The definitions of both kinds have schemas, so the API server has checked the types already.
const asApplication = (object: KubernetesObject): Application =>
  object as Partial<Application> as Application;
const asProject = (object: KubernetesObject): AppProject => object as Partial<AppProject> as AppProject;

/** Lists the objects of a kind and then reports every change, until something fails or the signal is aborted. */
export async function* watchObjects<T extends StoredObject>(
  client: Pick<KubeClient, 'listAll' | 'watchForever'>,
  type: ResourceType,
  read: (object: KubernetesObject) => T,
  selection: SelectOptions,
): AsyncGenerator<StoreEvent<T>, void, undefined> {
  while (true) {
    const objects: T[] = [];
    let resourceVersion = '';
    for await (const chunk of client.listAll(type, selection)) {
      for (const item of chunk.items) objects.push(read(item));
      resourceVersion = chunk.resourceVersion;
    }
    yield { type: 'SYNC', objects };
    try {
      for await (const event of client.watchForever(type, { ...selection, resourceVersion }))
        if (event.type !== 'BOOKMARK') yield { type: event.type, object: read(event.object) };
    } catch (error) {
      // After a long interruption, the server may no longer know what happened since then.
      if (!isExpired(error)) throw error;
    }
  }
}
