/** Random applications and projects, and objects with contents that comparisons have something to do with. */
import type { Application, AppProject } from '../../src/api/types.ts';
import { cloneJson, type JsonObject } from '../../src/json/index.ts';
import { type KubernetesObject, nameOf } from '../../src/kube/types.ts';
import { asLive, randomObject } from '../sync/random-objects.ts';
import type { Random } from './conformance.ts';
import { NO_OVERRIDE } from './fake-world.ts';

export const REPO = 'https://example.com/guestbook.git';
export const SIMULATED = 'https://sim.example.com';
export const SHA = 'a'.repeat(40);
export const STARTED = '2023-11-14T22:13:20Z';

/** Health by age, as in the simulated cluster. */
const HEALTH_SCRIPT = `
local annotations = obj.metadata.annotations or {}
local age = tonumber(annotations["test.example.com/age"] or "0")
local result = {status = "Healthy", message = ""}
for status in string.gmatch(annotations["test.example.com/health"] or "", "[^,]+") do
  result = {status = status, message = obj.metadata.name .. " is " .. status}
  if age == 0 then break end
  age = age - 1
end
if result.status == "error" then error("check failed") end
return result`;

/** Makes the controller judge the health of the simulated kinds as the simulated cluster does. */
export const HEALTH_OVERRIDES = Object.fromEntries(
  ['ConfigMap', 'Service', 'batch/Job', 'test.io/Thing', 'rbac.authorization.k8s.io/ClusterRole'].map(
    (kind) => [kind, { ...NO_OVERRIDE, HealthLua: HEALTH_SCRIPT, UseOpenLibs: true }],
  ),
);

const ALWAYS = { schedule: '* * * * *', duration: '1h', applications: ['*'] };

/** Leaves out fields without a value. */
export const some = (object: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/** Makes random things that belong together. */
export function applicationGenerator(random: Random) {
  const maybe = <T>(probability: number, value: () => T): T | undefined =>
    random.chance(probability) ? value() : undefined;
  /** A wanted object with contents, so that comparisons and ignore rules have something to do. */
  function wantedObject(index: number, hookRate: number): KubernetesObject {
    const object = randomObject(random, index, hookRate);
    const annotations = object.metadata?.annotations ?? {};
    if (random.chance(0.05)) annotations['test.example.com/apply'] = random.pick(['gone', 'long']);
    const setting = String(random.int(3));
    if (object.kind === 'ConfigMap') return { ...object, data: { setting, other: String(random.int(2)) } };
    if (object.kind === 'Service') return { ...object, spec: { ports: [{ port: 80 + random.int(2) }] } };
    if (object.kind === 'Thing')
      return { ...object, spec: { size: random.int(2), parts: [{ name: setting }] } };
    if (object.kind === 'Deployment')
      return {
        ...object,
        spec: {
          replicas: random.int(3),
          selector: { matchLabels: { app: 'a' } },
          template: {
            metadata: { labels: { app: 'a' } },
            spec: { containers: [{ name: 'main', image: `nginx:${setting}` }] },
          },
        },
      };
    return object;
  }

  /** The live version of an object, with the marks of its application and changes of others. */
  function liveObject(wanted: KubernetesObject): KubernetesObject {
    const object = cloneJson(asLive(random, wanted));
    const { apiVersion = '', kind = '', metadata = {} } = object;
    const group = apiVersion.includes('/') ? apiVersion.split('/')[0] : '';
    const owner = random.chance(0.9) ? 'web' : random.pick(['other', '']);
    if (owner) {
      const name = random.chance(0.95) ? nameOf(object) : 'copy';
      metadata.annotations = {
        ...metadata.annotations,
        'argocd.argoproj.io/tracking-id': `${owner}:${group}/${kind}:${metadata.namespace ?? 'app'}/${name}`,
      };
    }
    if (kind === 'ConfigMap' && random.chance(0.6)) object.data = { setting: 'live', extra: 'live' };
    if (kind === 'Deployment' && random.chance(0.6)) {
      (object.spec as JsonObject).replicas = 9;
      object.status = { replicas: 9, updatedReplicas: 9, availableReplicas: 9 };
    }
    if (kind === 'Thing' && random.chance(0.6))
      object.spec = { size: 7, parts: [{ name: 'live' }], more: true };
    return object;
  }

  function randomApplication(): Application {
    const isMulti = random.chance(0.2);
    const source = some({
      repoURL: REPO,
      path: 'guestbook',
      targetRevision: random.pick(['HEAD', 'main']),
    });
    const ignores = [
      { kind: 'ConfigMap', jsonPointers: ['/data/setting'] },
      { group: 'apps', kind: 'Deployment', jsonPointers: ['/spec/replicas'] },
      { group: 'apps', kind: 'Deployment', jqPathExpressions: ['.spec.template.spec.containers[].image'] },
      { group: 'test.io', kind: 'Thing', jsonPointers: [random.pick(['/spec/size', '/spec/parts/0/name'])] },
    ];
    const history = Array.from({ length: random.int(4) }, (_, index) => ({
      id: index + 3,
      revision: SHA,
      deployedAt: STARTED,
      source,
      initiatedBy: {},
    }));
    return {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: some({
        name: 'web',
        namespace: 'argocd',
        annotations: some({
          'argocd.argoproj.io/deletion-approved': maybe(0.2, () =>
            random.pick(['2023-11-14T22:13:20Z', '2030-01-01T00:00:00Z', '2020-01-01T00:00:00Z']),
          ),
          'argocd.argoproj.io/client-side-apply-migration-manager': maybe(0.25, () => 'someone'),
        }),
      }),
      spec: some({
        project: 'default',
        destination: { server: SIMULATED, namespace: 'app' },
        ...(isMulti ? { sources: [source, { ...source, path: 'more' }] } : { source }),
        ignoreDifferences: maybe(0.5, () => ignores.filter(() => random.chance(0.5))),
        revisionHistoryLimit: maybe(0.3, () => random.int(4)),
        syncPolicy: maybe(0.4, () =>
          some({
            managedNamespaceMetadata: maybe(0.6, () =>
              some({
                labels: maybe(0.7, () => ({ team: 'a' })),
                annotations: maybe(0.4, () => ({ owner: 'a' })),
              }),
            ),
          }),
        ),
      }),
      status: some({
        history: history.length > 0 ? history : undefined,
        conditions: maybe(0.1, () => [
          random.pick([
            { type: 'InvalidSpecError', message: 'no such project', lastTransitionTime: STARTED },
            { type: 'SharedResourceWarning', message: 'old', lastTransitionTime: STARTED },
            { type: 'SyncError', message: 'old', lastTransitionTime: STARTED },
          ]),
        ]),
      }),
    } as unknown as Application;
  }

  const randomProject = (): AppProject =>
    ({
      metadata: { name: 'default', namespace: 'argocd' },
      spec: some({
        sourceRepos: ['*'],
        destinations: [{ server: '*', namespace: random.pick(['*', '*', '*', 'app', '!other']) }],
        clusterResourceWhitelist: maybe(0.9, () => [{ group: '*', kind: '*' }]),
        namespaceResourceBlacklist: maybe(0.1, () => [{ group: '', kind: 'Service' }]),
        syncWindows: maybe(0.15, () => [
          random.pick([
            { ...ALWAYS, kind: 'allow' },
            { ...ALWAYS, kind: 'deny' },
            { ...ALWAYS, kind: 'deny', manualSync: true },
            { ...ALWAYS, kind: 'deny', syncOverrun: true },
            { ...ALWAYS, kind: 'deny', schedule: 'broken' },
            { ...ALWAYS, kind: 'deny', applications: ['other'] },
          ]),
        ]),
        destinationServiceAccounts: maybe(0.7, () => [
          random.pick([
            { server: SIMULATED, namespace: 'app', defaultServiceAccount: 'deployer' },
            { server: '*', namespace: '*', defaultServiceAccount: 'team:deployer' },
            { server: '*', namespace: 'other', defaultServiceAccount: 'deployer' },
            { server: '*', namespace: 'app', defaultServiceAccount: 'a*b' },
          ]),
        ]),
      }),
    }) as unknown as AppProject;

  return { maybe, wantedObject, liveObject, randomApplication, randomProject };
}
