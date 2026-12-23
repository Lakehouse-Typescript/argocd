/** A small installation of Argo CD: a fake API server, a fake repository, and controllers that work with them. */
import type { TestContext } from 'node:test';
import type { Application, AppProject } from '../../../src/api/types.ts';
import { openCache, type StoredAppState } from '../../../src/cache/index.ts';
import { KubeClient } from '../../../src/cluster/client.ts';
import {
  ApplicationController,
  type ApplicationControllerOptions,
} from '../../../src/controller/controller.ts';
import { ArgoError } from '../../../src/errors.ts';
import { getObject, stringifyJson } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import type { RepoService } from '../../../src/repo/types.ts';
import { Database } from '../../../src/settings/database.ts';
import { kubeObjectSource } from '../../../src/settings/kube-source.ts';
import { SettingsManager } from '../../../src/settings/manager.ts';
import { setAppInstance } from '../../../src/tracking/index.ts';
import { BUILT_IN_RESOURCES } from '../../cluster/support/built-in-resources.ts';
import { FakeApiServer } from '../../cluster/support/fake-api-server.ts';

export const NAMESPACE = 'argocd';
export const REPOSITORY = 'https://git.example.com/apps.git';
const LABELS = { 'app.kubernetes.io/part-of': 'argocd' };

const argoKind = (name: string, kind: string) => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  kind,
  namespaced: true,
});

/** Fields of an {@link application} to change. */
export interface ApplicationParts {
  metadata?: Application['metadata'];
  spec?: Partial<Application['spec']>;
  operation?: Application['operation'];
}

export class Installation {
  /** The cluster that Argo CD runs in and deploys to. */
  readonly api: FakeApiServer;
  readonly client: KubeClient;
  readonly appState: StoredAppState;
  /** Manifests by the path of the source. */
  readonly manifests = new Map<string, KubernetesObject[]>();
  /** The commit that all branches point to. */
  revision = '1'.repeat(40);
  /** Paths whose manifests were generated. */
  readonly generated: string[] = [];
  /** What to close after the test, in the order in which it was opened. */
  readonly #opened: { close(): unknown }[];

  private constructor(t: TestContext, api: FakeApiServer, appState: StoredAppState) {
    this.#opened = [api];
    t.after(async () => {
      for (const resource of this.#opened.reverse()) await resource.close();
    });
    this.api = api;
    this.appState = appState;
    this.client = this.#open(new KubeClient(api.connection, { qps: 10_000, burst: 10_000 }));
  }

  static async start(
    t: TestContext,
    {
      config = {},
      project = {},
    }: { config?: Record<string, string>; project?: Partial<AppProject['spec']> } = {},
  ): Promise<Installation> {
    const api = await FakeApiServer.start([
      ...BUILT_IN_RESOURCES,
      argoKind('applications', 'Application'),
      argoKind('appprojects', 'AppProject'),
      argoKind('applicationsets', 'ApplicationSet'),
    ]);
    const cache = await openCache({
      keyPrefix: '',
      compression: 'none',
      defaultTtlMs: 0,
      appStateTtlMs: 0,
      connectionStateTtlMs: 0,
      treeShardSize: 0,
    });
    for (const name of [NAMESPACE, 'web'])
      api.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
    for (const [name, data] of [
      ['argocd-cm', config],
      ['argocd-rbac-cm', {}],
    ] as const)
      api.put({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name, namespace: NAMESPACE, labels: LABELS },
        data,
      });
    api.put({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'argocd-secret', namespace: NAMESPACE, labels: LABELS },
      data: {},
    });
    const installation = new Installation(t, api, cache.appState);
    installation.addCluster('test', api);
    const spec = {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      clusterResourceWhitelist: [{ group: '*', kind: '*' }],
      ...project,
    };
    api.put({
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'AppProject',
      metadata: { name: 'default', namespace: NAMESPACE },
      spec,
    });
    return installation;
  }

  #open<T extends { close(): unknown }>(resource: T): T {
    this.#opened.push(resource);
    return resource;
  }

  addCluster(
    name: string,
    { connection: { server } }: FakeApiServer,
    extra: Record<string, string> = {},
  ): void {
    const values = { name, server, config: '{}', ...extra };
    this.api.put({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: `cluster-${name}`,
        namespace: NAMESPACE,
        labels: { ...LABELS, 'argocd.argoproj.io/secret-type': 'cluster' },
      },
      data: Object.fromEntries(Object.entries(values).map(([key, text]) => [key, btoa(text)])),
    });
  }

  /** Creates or replaces an application that deploys the manifests of a path to the namespace `web`. */
  putApplication(name: string, { metadata, spec, operation }: ApplicationParts = {}): void {
    this.api.put({
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: { name, namespace: NAMESPACE, ...metadata },
      spec: {
        project: 'default',
        source: { repoURL: REPOSITORY, path: name, targetRevision: 'main' },
        destination: { name: 'test', namespace: 'web' },
        ...spec,
      },
      ...(operation && { operation }),
    } as KubernetesObject);
  }

  application(name: string, namespace = NAMESPACE): Application | undefined {
    const object = this.api.get('argoproj.io/v1alpha1', 'Application', namespace, name);
    return object as Partial<Application> as Application | undefined;
  }

  /** `sync status, health status, operation phase` of an application. */
  stateOf(name: string, namespace = NAMESPACE): string {
    const status = this.application(name, namespace)?.status;
    const parts = [status?.sync?.status, status?.health?.status, status?.operationState?.phase];
    return parts.map((part) => part ?? '-').join(', ');
  }

  /** Messages of the Kubernetes events about an application. */
  eventsOf(name: string): string[] {
    return this.api
      .list('v1', 'Event')
      .filter((event) => getObject(event, 'involvedObject')?.name === name)
      .map((event) => `${event.reason}: ${event.message}`);
  }

  /** Starts a controller, which ends with the test. */
  async startController(options: Partial<ApplicationControllerOptions> = {}): Promise<ApplicationController> {
    const settings = this.#open(await SettingsManager.open(kubeObjectSource(this.client, NAMESPACE)));
    const database = await Database.open(settings, { getServerVersion: async () => 'v1.37.0' });
    const { tuning, ...others } = options;
    return this.#open(
      await ApplicationController.start({
        client: this.client,
        settings,
        database,
        repoService: this.#repoService(),
        cache: this.appState,
        ...others,
        tuning: {
          waveDelayMs: 0,
          clusterCache: { batchEvents: false },
          clusterClient: { qps: 10_000, burst: 10_000 },
          ...tuning,
        },
      }),
    );
  }

  #repoService(): RepoService {
    const service: Pick<RepoService, 'generateManifest' | 'resolveRevision'> = {
      generateManifest: async ({ applicationSource, appName, namespace, appLabelKey, trackingMethod }) => {
        const { path = '' } = applicationSource ?? {};
        this.generated.push(path);
        const manifests = this.manifests.get(path);
        if (!manifests) throw new ArgoError('NOT_FOUND', `${path}: app path does not exist`);
        return {
          manifests: manifests.map((object) =>
            stringifyJson(
              setAppInstance(object, {
                labelKey: appLabelKey ?? '',
                appName: appName ?? '',
                namespace: namespace ?? '',
                trackingMethod: trackingMethod ?? '',
              }),
            ),
          ),
          revision: this.revision,
          sourceType: 'Directory',
        };
      },
      resolveRevision: async () => ({ revision: this.revision }),
    };
    return service as RepoService;
  }
}

/** A ConfigMap in the namespace `web`. */
export const configMap = (
  name: string,
  data: Record<string, string> = {},
  metadata: KubernetesObject['metadata'] = {},
): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, namespace: 'web', ...metadata },
  data,
});
