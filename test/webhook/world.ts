/** A webhook handler that works on a few applications in memory. */
import assert from 'node:assert/strict';
import type { Application, Cluster } from '../../src/api/types.ts';
import { drySourceOf, instanceName, sourcesOf } from '../../src/application/index.ts';
import { MemoryCache } from '../../src/cache/index.ts';
import { MetricsRegistry } from '../../src/metrics/registry.ts';
import { effectiveSourceIntegrity } from '../../src/project/index.ts';
import { manifestKey, RepoCache } from '../../src/repo/repo-cache.ts';
import { ServerSettings } from '../../src/settings/server-settings.ts';
import { WebhookHandler, type WebhookHandlerOptions } from '../../src/webhook/index.ts';
import type { WebhookCase } from './cases.ts';
import { NO_SECRETS } from './payloads.ts';

const CLUSTER: Cluster = {
  server: 'https://kubernetes.default.svc',
  name: 'in-cluster',
  config: { tlsClientConfig: { insecure: false } },
};
const CLUSTER_INFO = {
  applicationsCount: 0,
  serverVersion: '1.37.0',
  apiVersions: ['v1'],
};

/** The handler for the world of a case. */
export async function start(
  world: WebhookCase,
  more: Partial<WebhookHandlerOptions> = {},
): Promise<{ handler: WebhookHandler; patches: string[]; metrics: MetricsRegistry }> {
  const patches: string[] = [];
  const metrics = new MetricsRegistry();
  const projects = new Map(world.projects.map((project) => [`argocd/${project.metadata.name}`, project]));
  const repoCache = new RepoCache(new MemoryCache());
  for (const { application: name, source: index, revision } of world.cached) {
    const app = world.applications.find(({ metadata }) => metadata.name === name) as Application;
    const { spec } = app;
    const sources = [...sourcesOf(spec), ...(spec.sourceHydrator ? [drySourceOf(spec.sourceHydrator)] : [])];
    const project = projects.get(`argocd/${spec.project}`);
    const sourceIntegrity = project && effectiveSourceIntegrity(project);
    const key = manifestKey(
      {
        applicationSource: sources[index]!,
        kubeVersion: CLUSTER_INFO.serverVersion,
        apiVersions: CLUSTER_INFO.apiVersions,
        namespace: spec.destination.namespace ?? '',
        trackingMethod: 'annotation',
        appLabelKey: 'mycompany.com/appname',
        appName: instanceName(app, 'argocd'),
        installationID: '',
        ...(sourceIntegrity && { sourceIntegrity }),
      },
      revision,
      new Map(),
    );
    await repoCache.setManifests(key, {
      manifestResponse: { revision, manifests: ['{}'] },
      mostRecentError: '',
      firstFailureTimestamp: 0,
      numberOfConsecutiveFailures: 0,
      numberOfCachedResponsesReturned: 0,
    });
  }
  const webhookHandler = new WebhookHandler({
    namespace: 'argocd',
    applicationNamespaces: world.appNamespaces,
    applications: { values: () => world.applications.values() as Generator<Application> },
    projects: { get: (key) => projects.get(key) },
    client: {
      async patch(namespace, name, type, patch) {
        assert.equal(type, 'merge');
        const { annotations = {} } = (patch as { metadata: { annotations?: Record<string, string> } })
          .metadata;
        const [refresh, hydrate = ''] = ['refresh', 'hydrate'].map(
          (key) => annotations[`argocd.argoproj.io/${key}`],
        );
        patches.push(`${namespace}/${name} refresh=${refresh} hydrate=${hydrate}`);
        return world.applications[0]!;
      },
    },
    settings: {
      getSettings: () => settingsWith(world),
      getMaxWebhookPayloadSize: () => world.maxBytes ?? 50 * 1024 * 1024,
      getAppInstanceLabelKey: () => 'mycompany.com/appname',
      getTrackingMethod: () => 'annotation',
      getInstallationId: () => '',
      getWebhookRefreshJitterMs: () => 0,
      getWebhookRefreshJitterThreshold: () => 10,
    },
    database: {
      getDestinationCluster: async () => CLUSTER,
      repositories: { list: () => world.repositories },
    },
    appState: { getClusterInfo: async () => CLUSTER_INFO },
    repoCache,
    metrics,
    ...more,
  });
  return { handler: webhookHandler, patches, metrics };
}

function settingsWith({ secrets }: WebhookCase): ServerSettings {
  const names = {
    github: 'github.secret',
    gitlab: 'gitlab.secret',
    bitbucketUuid: 'bitbucket.uuid',
    bitbucketServer: 'bitbucketserver.secret',
    gogs: 'gogs.secret',
    harbor: 'harbor.secret',
    dockerHub: 'dockerhub.secret',
    azureDevOpsUsername: 'azuredevops.username',
    azureDevOpsPassword: 'azuredevops.password',
  };
  assert.deepEqual(Object.keys(names).sort(), Object.keys(NO_SECRETS).sort());
  return Object.create(ServerSettings.prototype, {
    webhookSecrets: { value: { ...NO_SECRETS, ...secrets } },
  }) as ServerSettings;
}
