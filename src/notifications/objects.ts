/** What the controller knows about the cluster: read from memory, written through the API server. */
import type { Application, AppProject } from '../api/types.ts';
import { watchObjects } from '../application/kube-client.ts';
import { ResourceStore, type StoredObject, type StoreEvent } from '../application/store.ts';
import type { KubeClient, ResourceType, SelectOptions } from '../cluster/client.ts';
import { matchInList } from '../glob/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { Logger } from '../log.ts';
import { configMapData, secretData } from '../settings/objects.ts';
import type { SettingsObject } from './apis.ts';

/** Name of the ConfigMap with the settings of notifications. */
export const DEFAULT_CONFIG_MAP_NAME = 'argocd-notifications-cm';
/** Name of the Secret with their secrets. */
export const DEFAULT_SECRET_NAME = 'argocd-notifications-secret';

/** The part of a `KubeClient` that the controller uses. */
export type NotificationsKube = Pick<KubeClient, 'get' | 'listAll' | 'patch' | 'watchForever'>;

/** Options of {@link ControllerObjects}. */
export interface ControllerObjectsOptions {
  kube: NotificationsKube;
  /** Namespace of Argo CD. */
  namespace: string;
  /** Other namespaces with applications; patterns are allowed. */
  applicationNamespaces: readonly string[];
  /** Selects the applications; empty for all. */
  labelSelector: string;
  configMapName: string;
  secretName: string;
  /** Whether other namespaces can have settings. */
  hasSelfService: boolean;
  logger: Logger;
}

const argoType = (name: string): ResourceType => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  namespaced: true,
});
const coreType = (name: string): ResourceType => ({ group: '', version: 'v1', name, namespaced: true });

export const APPLICATIONS = argoType('applications');
export const PROJECTS = argoType('appprojects');
export const CONFIG_MAPS = coreType('configmaps');
export const SECRETS = coreType('secrets');

/** Follows applications, projects and the settings of notifications. */
export class ControllerObjects {
  readonly applications: ResourceStore<Application>;
  readonly projects: ResourceStore<AppProject>;
  readonly configMaps: ResourceStore<SettingsObject>;
  readonly secrets: ResourceStore<SettingsObject>;
  readonly #options: ControllerObjectsOptions;

  constructor(options: ControllerObjectsOptions) {
    const { logger } = options;
    this.#options = options;
    this.applications = new ResourceStore(logger);
    this.projects = new ResourceStore(logger);
    this.configMaps = new ResourceStore(logger);
    this.secrets = new ResourceStore(logger);
  }

  /** Follows the objects until the signal is aborted. `onReady` is called when all of them are known. */
  async follow(signal: AbortSignal, onReady: () => void): Promise<void> {
    const { kube, namespace, applicationNamespaces, labelSelector } = this.#options;
    const { configMapName, secretName, hasSelfService } = this.#options;
    const ready: Promise<void>[] = [];
    const running: Promise<void>[] = [];
    const follow = <T extends StoredObject>(
      store: ResourceStore<T>,
      type: ResourceType,
      read: (object: KubernetesObject) => T,
      selection: SelectOptions,
      isWanted?: (object: T) => boolean,
    ): void => {
      const watch = (stop: AbortSignal): AsyncIterable<StoreEvent<T>> =>
        selected(watchObjects(kube, type, read, { ...selection, signal: stop }), isWanted);
      ready.push(new Promise((resolve) => running.push(store.follow(watch, signal, resolve))));
    };
    const byName = (name: string): SelectOptions => ({
      ...(hasSelfService ? {} : { namespace }),
      fieldSelector: `metadata.name=${name}`,
    });
    const labels = labelSelector === '' ? {} : { labelSelector };
    const place = applicationNamespaces.length > 0 ? {} : { namespace };
    follow(this.applications, APPLICATIONS, asApplication, { ...place, ...labels }, ({ metadata }) =>
      this.isAllowed(metadata.namespace ?? ''),
    );
    follow(this.projects, PROJECTS, asProject, { namespace });
    follow(this.configMaps, CONFIG_MAPS, readConfigMap, byName(configMapName));
    follow(this.secrets, SECRETS, readSecret, byName(secretName));
    void Promise.all(ready).then(onReady);
    await Promise.all(running);
  }

  /** Whether the controller looks after the applications of a namespace. */
  isAllowed(namespace: string): boolean {
    const { applicationNamespaces, logger } = this.#options;
    return (
      namespace === this.#options.namespace || matchInList(applicationNamespaces, namespace, 'regexp', logger)
    );
  }

  /** A project by its name. It may be so new that only the API server knows it. */
  async getProject(name: string, signal: AbortSignal): Promise<AppProject> {
    const { kube, namespace } = this.#options;
    return (
      this.projects.get(`${namespace}/${name}`) ??
      asProject(await kube.get(PROJECTS, name, { namespace, signal }))
    );
  }

  /** Changes annotations of an application; `null` removes one. */
  async annotate(
    { metadata }: Application,
    annotations: Readonly<Record<string, string | null>>,
    signal: AbortSignal,
  ): Promise<void> {
    const { name = '', namespace = '' } = metadata;
    const patch = { metadata: { annotations } };
    const saved = await this.#options.kube.patch(APPLICATIONS, name, 'merge', patch, { namespace, signal });
    this.applications.writeBack(asApplication(saved));
  }
}

/** Leaves out objects of complete lists. The controller itself skips single ones, and says so. */
async function* selected<T>(
  events: AsyncIterable<StoreEvent<T>>,
  isWanted: (object: T) => boolean = () => true,
): AsyncGenerator<StoreEvent<T>, void, undefined> {
  for await (const event of events)
    yield event.type === 'SYNC' ? { type: 'SYNC', objects: event.objects.filter(isWanted) } : event;
}

// The definitions of both kinds have schemas, so the API server has checked the types already.
const asApplication = (object: KubernetesObject): Application =>
  object as Partial<Application> as Application;
const asProject = (object: KubernetesObject): AppProject => object as Partial<AppProject> as AppProject;

const readConfigMap = (object: KubernetesObject): SettingsObject => ({
  metadata: object.metadata ?? {},
  data: configMapData(object),
});
const readSecret = (object: KubernetesObject): SettingsObject => ({
  metadata: object.metadata ?? {},
  data: secretData(object),
});
