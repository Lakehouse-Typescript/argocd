/** Runs applications through their life and records everything that the controller leaves behind. */
import type {
  Application,
  ApplicationSpec,
  AppProjectSpec,
  Operation,
  ResourceStatus,
} from '../../../src/api/types.ts';
import type { StoredAppState } from '../../../src/cache/index.ts';
import type { KubeClient, ResourceType } from '../../../src/cluster/client.ts';
import {
  cloneJson,
  compareStrings,
  isObject,
  type JsonObject,
  stringifyJson,
} from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { toResourceType } from './resource-type.ts';
import {
  CLUSTER,
  commit,
  createRepository,
  DIRECTORY,
  NAMESPACE,
  REPOSITORY,
  TYPES,
  type World,
} from './world.ts';

/** One thing that happens to an application. */
export type Step =
  | { do: 'refresh'; hard?: boolean }
  | { do: 'sync'; sync?: Operation['sync']; retry?: Operation['retry'] }
  /** Changes the repository of the scenario. */
  | { do: 'commit'; files: Readonly<Record<string, string | null>> }
  /** Changes the application with a merge patch. */
  | { do: 'patch'; patch: JsonObject }
  /** Changes a live object with a merge patch, behind the back of the controller. */
  | { do: 'edit'; object: ResourceStatus; patch: JsonObject }
  /** Creates objects in the namespace of the application. */
  | { do: 'create'; objects: readonly KubernetesObject[] }
  /** Deletes the first resource of the application behind the back of the controller. */
  | { do: 'lose' }
  /** Ends the operation as soon as it runs. */
  | { do: 'terminate'; sync?: Operation['sync'] }
  | { do: 'delete' };

/** The life of one application, which is called like the scenario and deploys to a namespace of its own. */
export interface Scenario {
  name: string;
  metadata?: Partial<Application['metadata']>;
  /** Taken as they are, over a source with everything in the repository. */
  spec?: Partial<ApplicationSpec>;
  /** What the repository of the scenario has at first. Without it, the scenario uses the shared one. */
  files?: Readonly<Record<string, string>>;
  /** Scenarios of the same group use the same names, so they run one after the other. */
  group?: string;
  /** What the project allows. Without it, the application belongs to the default project. */
  project?: AppProjectSpec;
  steps: readonly Step[];
}

/** What was there after a step. */
export type Snapshot = JsonObject;

const REFRESH = 'argocd.argoproj.io/refresh';
const FINALIZER = 'resources-finalizer.argocd.argoproj.io';
/** Time in which nothing must happen before the state counts as final. */
const QUIET_MS = 2500;
/** The same for applications whose pods do not become healthy. */
const PROGRESSING_MS = 12_000;
/** The same for applications with a request that nobody works on. */
const BUSY_MS = 20_000;
const LIMIT_MS = 45_000;

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const quietTime = ({ metadata, operation, status }: Application): number => {
  const isBusy =
    operation !== undefined ||
    metadata.annotations?.[REFRESH] !== undefined ||
    status?.reconciledAt === undefined ||
    metadata.deletionTimestamp !== undefined;
  if (isBusy) return BUSY_MS;
  return status.health?.status === 'Progressing' ? PROGRESSING_MS : QUIET_MS;
};

/** Plays a scenario. The result has a snapshot of the start and one for each step. */
export function play(
  world: World,
  appState: Pick<StoredAppState, 'getResourcesTree' | 'getManagedResources'>,
  scenario: Scenario,
): Promise<Snapshot[]> {
  return new Play(world, appState, scenario).run();
}

class Play {
  readonly #client: KubeClient;
  readonly #appState: Pick<StoredAppState, 'getResourcesTree' | 'getManagedResources'>;
  readonly #scenario: Scenario;
  readonly #name: string;

  constructor(
    { client }: World,
    appState: Pick<StoredAppState, 'getResourcesTree' | 'getManagedResources'>,
    scenario: Scenario,
  ) {
    this.#client = client;
    this.#appState = appState;
    this.#scenario = scenario;
    this.#name = scenario.name;
  }

  async run(): Promise<Snapshot[]> {
    const { files, metadata, project, spec, steps } = this.#scenario;
    const namespace = `e2e-${this.#name}`;
    const repository = `repositories/${this.#name}`;
    if (files) {
      createRepository(repository);
      commit(repository, files);
    }
    if (project)
      await this.#create(TYPES.projects, {
        apiVersion: 'argoproj.io/v1alpha1',
        kind: 'AppProject',
        metadata: { name: this.#name },
        spec: { ...project },
      });
    await this.#create(TYPES.applications, {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: { name: this.#name, finalizers: [FINALIZER], ...metadata },
      spec: {
        project: project ? this.#name : 'default',
        destination: { name: CLUSTER, namespace },
        ...(spec?.sources
          ? {}
          : {
              source: {
                repoURL: files ? `file://${DIRECTORY}/${repository}` : REPOSITORY,
                path: files ? '.' : this.#name,
                targetRevision: 'main',
              },
            }),
        ...spec,
      },
    });
    const snapshots = [await this.#snapshot()];
    for (const step of steps) {
      await this.#take(step, namespace, repository);
      snapshots.push(await this.#snapshot());
    }
    return snapshots;
  }

  async #take(step: Step, namespace: string, repository: string): Promise<void> {
    switch (step.do) {
      case 'refresh':
        return this.#refresh(step.hard ? 'hard' : 'normal');
      case 'sync':
        await this.#startSync(step.sync, step.retry);
        await this.#settle();
        return this.#refresh();
      case 'terminate':
        await this.#startSync(step.sync);
        while ((await this.#read())?.status?.operationState?.phase !== 'Running') await sleep(100);
        await sleep(1500);
        await this.#client.patch(
          TYPES.applications,
          this.#name,
          'merge',
          { status: { operationState: { phase: 'Terminating' } } },
          { namespace: NAMESPACE },
        );
        await this.#settle();
        return this.#refresh();
      case 'commit':
        commit(repository, step.files);
        return this.#refresh();
      case 'patch':
        await this.#patch(step.patch);
        return this.#refresh();
      case 'edit':
        await this.#client.patch(
          await toResourceType(this.#client, step.object),
          step.object.name ?? '',
          'merge',
          step.patch,
          { namespace },
        );
        // The controller must have seen the change, or the refresh sometimes compares with the old object.
        await sleep(1000);
        return this.#refresh();
      case 'create':
        for (const object of step.objects) {
          const [group = '', version = ''] =
            /^(?:(.*)\/)?(.*)$/.exec(object.apiVersion ?? '')?.slice(1) ?? [];
          const type = await toResourceType(this.#client, { group, version, kind: object.kind ?? '' });
          await this.#client.create(type, object, type.namespaced ? { namespace } : {});
        }
        return this.#refresh();
      case 'lose':
        await this.#lose((await this.#read())?.status?.resources ?? []);
        return this.#refresh();
      case 'delete':
        await this.#client.delete(TYPES.applications, this.#name, { namespace: NAMESPACE });
        return untilGone(() => this.#read());
    }
  }

  async #create(type: ResourceType, object: KubernetesObject): Promise<void> {
    await this.#client.create(type, object, { namespace: NAMESPACE });
  }

  async #read(): Promise<Application | undefined> {
    try {
      const object: Partial<Application> = await this.#client.get(TYPES.applications, this.#name, {
        namespace: NAMESPACE,
      });
      return object as Application;
    } catch {
      return undefined;
    }
  }

  async #patch(change: JsonObject): Promise<void> {
    await this.#client.patch(TYPES.applications, this.#name, 'merge', change, { namespace: NAMESPACE });
  }

  #refresh(kind = 'normal'): Promise<void> {
    return this.#patch({ metadata: { annotations: { [REFRESH]: kind } } });
  }

  #startSync(sync?: Operation['sync'], retry?: Operation['retry']): Promise<void> {
    const revision = this.#scenario.spec?.sources ? {} : { revision: 'main' };
    return this.#patch({
      operation: {
        initiatedBy: { username: 'admin' },
        retry: retry ?? {},
        sync: { ...revision, syncOptions: ['CreateNamespace=true'], ...sync },
      },
    });
  }

  /** Waits until the controller has nothing left to do. */
  async #settle(): Promise<Application | undefined> {
    let last = '';
    let since = Date.now();
    while (true) {
      const application = await this.#read();
      if (!application) return undefined;
      const { reconciledAt: _, ...status } = application.status ?? {};
      const text = stringifyJson(status);
      if (text !== last) since = Date.now();
      last = text;
      if (Date.now() - since > quietTime(application)) return application;
      await sleep(250);
    }
  }

  async #snapshot(): Promise<Snapshot> {
    const client = this.#client;
    const application = await this.#settle();
    const resources = application?.status?.resources ?? [];
    const live = await Promise.all(
      resources.map((resource) => readResource(client, resource).catch((error: unknown) => String(error))),
    );
    const { items } = await client.list(TYPES.events, {
      namespace: NAMESPACE,
      fieldSelector: `involvedObject.name=${this.#name}`,
    });
    // How often the health changes until it is final depends on the speed of the pods.
    const lasting = items.filter(({ message }) => !/^Updated health status/.test(String(message)));
    const events = lasting.map(({ involvedObject, metadata, ...event }) => ({
      ...pick(event, ['type', 'reason', 'message', 'source', 'reportingComponent', 'action', 'count']),
      involvedObject,
      labels: metadata?.labels,
      annotations: metadata?.annotations,
    }));
    // Objects of the same wave are applied at the same time, so the order of their results is a matter of luck.
    application?.status?.operationState?.syncResult?.resources?.sort((one, other) =>
      compareStrings(stringifyJson(one), stringifyJson(other)),
    );
    const tree = await this.#appState.getResourcesTree(this.#name);
    const managed = await this.#appState.getManagedResources(this.#name);
    return comparable({ application, live, events: distinct(events), tree, managed });
  }

  async #lose(resources: readonly ResourceStatus[]): Promise<void> {
    const client = this.#client;
    for (const resource of resources) {
      try {
        const type = await toResourceType(client, resource);
        const options = type.namespaced ? { namespace: resource.namespace ?? '' } : {};
        await client.delete(type, resource.name ?? '', options);
        return await untilGone(() => readResource(client, resource).catch(() => undefined));
      } catch {
        // It was not there; the next one will do.
      }
    }
  }
}

async function untilGone(read: () => Promise<unknown>): Promise<void> {
  const end = Date.now() + LIMIT_MS;
  while ((await read()) !== undefined) {
    if (Date.now() > end) return; // The snapshot shows what is left.
    await sleep(250);
  }
}

async function readResource(client: KubeClient, resource: ResourceStatus): Promise<KubernetesObject> {
  const type = await toResourceType(client, resource);
  return client.get(
    type,
    resource.name ?? '',
    type.namespaced ? { namespace: resource.namespace ?? '' } : {},
  );
}

const pick = (object: Record<string, unknown>, keys: readonly string[]): JsonObject =>
  Object.fromEntries(keys.flatMap((key) => (object[key] === undefined ? [] : [[key, object[key]]])));

const distinct = (values: readonly unknown[]): unknown[] => {
  const texts = new Set(values.map((value) => stringifyJson(comparable(value))));
  return [...texts].sort(compareStrings).map((text) => JSON.parse(text));
};

/** Fields that differ from one run to the next. */
const VOLATILE = new Set([
  'uid',
  'resourceVersion',
  'managedFields',
  'generation',
  'clusterIP',
  'clusterIPs',
  'podIP',
  'podIPs',
  'hostIP',
  'hostIPs',
  'nodePort',
  'containerID',
  'imageID',
  'controller-uid',
  'batch.kubernetes.io/controller-uid',
]);

/** An empty structure of Go is written now and then, depending on how the original stores the object. */
const MAYBE_EMPTY = new Set(['sourceHydrator', 'summary', 'health']);
const isEmpty = (value: unknown): boolean => isObject(value) && Object.keys(value).length === 0;

/** Replaces everything that would differ between two runs of the same program. */
export function comparable<T>(value: T): T {
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (isObject(item))
      return Object.fromEntries(
        Object.entries(item)
          .filter(([key, child]) => !(MAYBE_EMPTY.has(key) && isEmpty(child)))
          // The kubelet writes the resources of a pod to its status a moment later.
          .filter(([key]) => !(key === 'resources' && 'qosClass' in item))
          // The status of a container has the name that the runtime knows the image by, whatever the pod calls it.
          .map(([key, child]) => [
            key,
            VOLATILE.has(key) || (key === 'image' && 'imageID' in item) ? `<${key}>` : visit(child),
          ]),
      );
    if (typeof item !== 'string') return item;
    if (/^\s*[[{]/.test(item))
      try {
        return stringifyJson(visit(JSON.parse(item)));
      } catch {
        // It only looks like JSON.
      }
    return (
      item
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g, '<time>')
        // The original writes manifests to temporary files.
        .replace(/"\/dev\/shm\/\d+"/g, '"manifest"')
        .replace(/-(presync|sync|postsync|syncfail)-\d{10}\b/g, '-$1-<seconds>')
        .replace(/-[bcdf-hj-np-tv-z2-9]{5}$/, '-<random>')
    );
  };
  return visit(cloneJson(value)) as T;
}
