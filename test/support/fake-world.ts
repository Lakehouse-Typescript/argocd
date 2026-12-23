/** A made-up world for the controller: settings, repositories and one cluster, all in memory. */
import type {
  Application,
  AppProject,
  Cluster,
  ResourceDiff,
  ResourceOverride,
} from '../../src/api/types.ts';
import type {
  AppStateCache,
  ControllerDatabase,
  ControllerSettings,
  LiveCluster,
  LiveState,
} from '../../src/controller/ports.ts';
import { ArgoError } from '../../src/errors.ts';
import { cloneJson, type JsonObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { gvkOf, type KubernetesObject, keyText, resourceKeyOf } from '../../src/kube/types.ts';
import type { ManifestRequest, RepoService } from '../../src/repo/types.ts';

/** A cluster and the namespace that Argo CD runs in. */
export const SERVER = 'https://kubernetes.default.svc';
export const NAMESPACE = 'argocd';

/** What the fake repo server answers for one repository. */
export interface FakeRepo {
  manifests?: string[];
  revision?: string;
  sourceType?: string;
  error?: string;
  /** Problems of a signature check; without this field there was no check. */
  problems?: string[];
  changes?: boolean;
  resolved?: string;
}

/** Settings that tests vary. */
export interface FakeSettings {
  labelKey: string;
  trackingMethod: string;
  installationId: string;
  /** `group/kind` texts. */
  excluded: string[];
  /** Label selectors by `group/kind`. */
  selectors: Record<string, string>;
  overrides: Record<string, ResourceOverride>;
  aggregatedRoles: boolean;
  /** Whether syncs act as a service account of the project, and whether they fail without one. */
  impersonation?: 'enabled' | 'enforced';
}

/** Everything around the controller. */
export interface World {
  app: Application;
  project: AppProject;
  settings: FakeSettings;
  repos: Record<string, FakeRepo>;
  live: KubernetesObject[];
  liveError: string;
  clusterScoped: string[];
  unknown: string[];
}

const split = (text: string): { group: string; kind: string } => {
  const [group = '', kind = ''] = text.split('/');
  return { group, kind };
};

/** The settings as the data of `argocd-cm`. */
export function configOf(settings: FakeSettings): Record<string, string> {
  const entry = (text: string): JsonObject => {
    const { group, kind } = split(text);
    return { apiGroups: [group], kinds: [kind], clusters: ['*'] };
  };
  const config: Record<string, string> = {
    'application.instanceLabelKey': settings.labelKey,
    'application.resourceTrackingMethod': settings.trackingMethod,
    'resource.compareoptions': stringifyJson({ ignoreAggregatedRoles: settings.aggregatedRoles }),
    'resource.exclusions': stringifyJson(settings.excluded.map(entry)),
    'resource.selectors': stringifyJson(
      Object.entries(settings.selectors).map(([text, selector]) => ({ ...entry(text), selector })),
    ),
  };
  if (settings.impersonation) {
    config['application.sync.impersonation.enabled'] = 'true';
    config['application.sync.impersonation.enforced'] = String(settings.impersonation === 'enforced');
  }
  if (settings.installationId) config.installationID = settings.installationId;
  for (const [text, { HealthLua, UseOpenLibs, IgnoreDifferences }] of Object.entries(settings.overrides)) {
    const name = text.replace(/^\//, '').replace('/', '_');
    if (HealthLua) config[`resource.customizations.health.${name}`] = HealthLua;
    if (UseOpenLibs) config[`resource.customizations.useOpenLibs.${name}`] = 'true';
    if (IgnoreDifferences.jsonPointers)
      config[`resource.customizations.ignoreDifferences.${name}`] = stringifyJson({
        jsonPointers: IgnoreDifferences.jsonPointers,
      });
  }
  return config;
}

const NO_IGNORES = { jsonPointers: null, jqPathExpressions: null, managedFieldsManagers: null };
export const NO_OVERRIDE: ResourceOverride = {
  HealthLua: '',
  UseOpenLibs: false,
  Actions: '',
  IgnoreDifferences: NO_IGNORES,
  IgnoreResourceUpdates: NO_IGNORES,
  KnownTypeFields: null,
};

/** The same settings as the controller gets them. */
export function settingsOf(settings: FakeSettings): ControllerSettings {
  const overrides = new Map(Object.entries(settings.overrides));
  // By default the status of all kinds is ignored in comparisons.
  if (!overrides.has('*/*'))
    overrides.set('*/*', {
      ...NO_OVERRIDE,
      IgnoreDifferences: { ...NO_OVERRIDE.IgnoreDifferences, jsonPointers: ['/status'] },
    });
  return {
    getAppInstanceLabelKey: () => settings.labelKey,
    getTrackingMethod: () => settings.trackingMethod || 'annotation',
    getInstallationId: () => settings.installationId,
    getResourceOverrides: () => overrides,
    getResourcesFilter: () => ({
      isExcludedResource: (group, kind) => settings.excluded.includes(`${group}/${kind}`),
      getLabelSelector: (group, kind) => settings.selectors[`${group}/${kind}`] ?? '',
    }),
    getResourceCompareOptions: () => ({ ignoreAggregatedRoles: settings.aggregatedRoles }),
    getEnabledSourceTypes: () => ({ Directory: true, Helm: true, Kustomize: true, Plugin: true }),
    getKustomizeSettings: () => ({ BuildOptions: '', BinaryPath: '', Versions: null }),
    getHelmSettings: () => ({ ValuesFileSchemes: ['https', 'http'] }),
    getSensitiveAnnotations: () => [],
    getAllowedNodeLabels: () => [],
    isImpersonationEnabled: () => settings.impersonation !== undefined,
    isImpersonationEnforced: () => settings.impersonation === 'enforced',
  };
}

const inCluster: Cluster = { server: SERVER, name: 'in-cluster', config: {} } as Cluster;

/** The parts that a controller is built from. `world` may be changed between calls. */
export interface FakePorts {
  settings: ControllerSettings;
  database: ControllerDatabase;
  liveState: LiveState;
  repoService: RepoService;
  cache: AppStateCache;
  namespace: string;
  /** What the repo server was asked, for comparison with the original. */
  requests: JsonObject[];
}

export function fakePorts(world: World): FakePorts {
  const requests: JsonObject[] = [];
  const managed = new Map<string, ResourceDiff[]>();
  const repoOf = (url = ''): FakeRepo => {
    const repo = world.repos[url];
    if (!repo) throw new ArgoError('NOT_FOUND', 'unknown repo');
    return repo;
  };
  const record = (name: string, value: unknown): void => {
    requests.push({ [name]: parseJson(stringifyJson(value)) });
  };
  const repoService: Pick<RepoService, 'generateManifest' | 'updateRevisionForPaths' | 'resolveRevision'> = {
    generateManifest: async (request: ManifestRequest) => {
      record('generate', request);
      const { error, problems, manifests, revision, sourceType } = repoOf(request.applicationSource?.repoURL);
      if (error) throw new ArgoError('INTERNAL', error);
      return {
        manifests: manifests ?? [],
        revision: revision ?? '',
        sourceType: sourceType ?? '',
        ...(problems ? { sourceIntegrityResult: { Checks: [{ Name: 'GIT/GPG', Problems: problems }] } } : {}),
      };
    },
    updateRevisionForPaths: async (request) => {
      record('update', request);
      const { changes = false, resolved = '' } = world.repos[request.applicationSource?.repoURL ?? ''] ?? {};
      return { changes, revision: resolved };
    },
    resolveRevision: async (request) => {
      record('resolve', { revision: request.ambiguousRevision ?? '', index: request.sourceIndex ?? 0 });
      return { revision: world.repos[request.repo.repo ?? '']?.resolved ?? '' };
    },
  };
  const live: Pick<
    LiveCluster,
    'server' | 'kubeVersion' | 'apiVersions' | 'types' | 'isNamespaced' | 'getManagedLiveObjects'
  > = {
    server: SERVER,
    kubeVersion: '1.37',
    apiVersions: [],
    types: undefined,
    isNamespaced: (group, kind) =>
      world.unknown.includes(`${group}/${kind}`)
        ? undefined
        : !world.clusterScoped.includes(`${group}/${kind}`),
    getManagedLiveObjects: async () => {
      if (world.liveError) throw new ArgoError('INTERNAL', world.liveError);
      return new Map(world.live.map((object) => [keyText(resourceKeyOf(object)), cloneJson(object)]));
    },
  };
  return {
    settings: settingsOf(world.settings),
    database: {
      getDestinationCluster: async () => inCluster,
      getCluster: () => inCluster,
      getClusterServersByName: (name) => (name === inCluster.name ? [inCluster.server] : []),
      getProjectClusters: () => [],
      getRepository: async (url) => ({ repo: url }),
      listHelmRepositories: async () => [],
      listOciRepositories: async () => [],
      getAllHelmRepositoryCredentials: async () => [],
      getAllOciRepositoryCredentials: async () => [],
    },
    liveState: { getCluster: async () => live as LiveCluster },
    repoService: repoService as RepoService,
    cache: {
      getManagedResources: async (name) => managed.get(name),
      setManagedResources: async (name, resources) => {
        if (resources) managed.set(name, [...resources]);
        else managed.delete(name);
      },
      getResourcesTree: async () => undefined,
      setResourcesTree: async () => undefined,
      invalidate: () => undefined,
    },
    namespace: NAMESPACE,
    requests,
  };
}

/** `group/Kind` of an object. */
export function kindText(object: KubernetesObject): string {
  const { group, kind } = gvkOf(object);
  return `${group}/${kind}`;
}
