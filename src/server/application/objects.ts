/** The applications themselves, as Kubernetes stores them: every call is a request. */
import type { Application } from '../../api/types.ts';
import type { ApplicationClient } from '../../application/client.ts';
import type { KubeClient, ResourceType } from '../../cluster/client.ts';
import type { KubernetesObject } from '../../kube/types.ts';
import { asGoWrites } from './context.ts';

const APPLICATIONS: ResourceType = {
  group: 'argoproj.io',
  version: 'v1alpha1',
  name: 'applications',
  namespaced: true,
};

/** Reads and changes applications. */
export class ApplicationObjects implements Omit<ApplicationClient, 'patchProject'> {
  readonly #kube: KubeClient;

  constructor(kube: KubeClient) {
    this.#kube = kube;
  }

  /** @param resourceVersion The oldest version that will do. Without it, it is the current one. */
  async get(
    namespace: string,
    name: string,
    signal?: AbortSignal,
    resourceVersion = '',
  ): Promise<Application> {
    const options = { namespace, signal, ...(resourceVersion !== '' && { resourceVersion }) };
    return asApplication(await this.#kube.get(APPLICATIONS, name, options));
  }

  /** Stores a new application in a namespace. */
  async create(namespace: string, application: Application, signal?: AbortSignal): Promise<Application> {
    return asApplication(await this.#kube.create(APPLICATIONS, written(application), { namespace, signal }));
  }

  async update(application: Application, signal?: AbortSignal): Promise<Application> {
    const { namespace = '' } = application.metadata;
    return asApplication(await this.#kube.update(APPLICATIONS, written(application), { namespace, signal }));
  }

  async patch(
    namespace: string,
    name: string,
    type: 'json' | 'merge',
    patch: unknown,
    signal?: AbortSignal,
  ): Promise<Application> {
    return asApplication(await this.#kube.patch(APPLICATIONS, name, type, patch, { namespace, signal }));
  }

  /** Deletes an application, or marks it as deleted when it has finalizers. */
  async delete(namespace: string, name: string, signal?: AbortSignal): Promise<void> {
    await this.#kube.delete(APPLICATIONS, name, { namespace, signal });
  }
}

/** Fields that the definition does not have are left out, and those that it requires are there. */
const written = (application: Application): KubernetesObject => ({
  ...asGoWrites('v1alpha1.Application', application),
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
});

// The definition has a schema, so the API server has checked the types already.
const asApplication = (object: KubernetesObject): Application =>
  object as Partial<Application> as Application;
