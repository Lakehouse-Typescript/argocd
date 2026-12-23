/** Random objects with annotations that the simulated cluster understands. */
import { setOwn } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import type { Random } from '../support/conformance.ts';

const KINDS = [
  'v1 ConfigMap',
  'v1 Service',
  'apps/v1 Deployment',
  'batch/v1 Job',
  'v1 Pod',
  'rbac.authorization.k8s.io/v1 ClusterRole',
  'test.io/v1 Thing',
];
const HOOKS = [
  'PreSync',
  'Sync',
  'PostSync',
  'SyncFail',
  'Skip',
  'PreSync,PostSync',
  'Sync,SyncFail',
  'Sync,Skip',
  'Nonsense',
];
const HELM_HOOKS = ['pre-install', 'post-install,post-upgrade', 'test', 'crd-install', 'pre-upgrade'];
const POLICIES = ['HookSucceeded', 'HookFailed', 'BeforeHookCreation', 'HookSucceeded,HookFailed'];
const SYNC_OPTIONS = [
  'Prune=false',
  'Prune=confirm',
  'PruneLast=true',
  'Replace=true',
  'Force=true',
  'Validate=false',
  'ServerSideApply=true',
  'ServerSideApply=false',
  'SkipDryRunOnMissingResource=true',
];
const HEALTH = [
  'Healthy',
  'Progressing,Healthy',
  'Progressing,Progressing,Healthy',
  'Progressing,Degraded',
  'Degraded',
  'Suspended,Healthy',
  'Unknown',
  'Missing',
  'error',
];

/** One object with random annotations. `hookRate` is the share of hooks. */
export function randomObject(random: Random, index: number, hookRate: number): KubernetesObject {
  const annotations: Record<string, string> = {};
  const annotate = (rate: number, name: string, values: readonly string[]): void => {
    if (random.chance(rate)) setOwn(annotations, name, random.pick(values));
  };
  if (random.chance(hookRate)) {
    if (random.chance(0.8)) annotate(1, 'argocd.argoproj.io/hook', HOOKS);
    else annotate(1, 'helm.sh/hook', HELM_HOOKS);
    annotate(0.5, 'argocd.argoproj.io/hook-delete-policy', POLICIES);
    annotate(0.2, 'helm.sh/hook-weight', ['1', '-2']);
  }
  annotate(0.35, 'argocd.argoproj.io/sync-wave', ['-1', '1', '2', '5', 'x']);
  annotate(0.25, 'argocd.argoproj.io/sync-options', [...SYNC_OPTIONS, 'Replace=true, Force=true']);
  annotate(0.7, 'test.example.com/health', HEALTH);
  annotate(0.05, 'test.example.com/apply', ['fail', 'invalid']);
  annotate(0.05, 'test.example.com/update', ['fail']);
  annotate(0.05, 'test.example.com/delete', ['fail']);
  annotate(0.05, 'test.example.com/migrate', ['fail']);
  annotate(0.1, 'test.example.com/touch', ['true']);
  annotate(0.08, 'test.example.com/vanish', ['1', '2']);
  const [apiVersion, kind] = random.pick(KINDS).split(' ') as [string, string];
  const isGenerated = random.chance(0.15) && annotations['argocd.argoproj.io/hook'] !== undefined;
  const name = `${random.chance(0.03) ? 'hidden' : 'item'}-${index}`;
  return {
    apiVersion,
    kind,
    metadata: {
      ...(isGenerated ? { generateName: `${name}-` } : { name }),
      ...(random.chance(0.3) && { namespace: random.pick(['app', 'other']) }),
      ...(random.chance(0.1) && { finalizers: ['example.com/hold'] }),
      annotations,
    },
    ...(kind === 'Pod' && { spec: { containers: [{ name: 'main', image: 'nginx' }] } }),
  };
}

/** Defines the kind `Thing`. */
export const definition = (random: Random): KubernetesObject => ({
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: {
    name: 'things.test.io',
    ...(random.chance(0.3) && { annotations: { 'argocd.argoproj.io/sync-wave': '3' } }),
  },
  spec: { group: 'test.io', names: { kind: 'Thing' } },
  status: { conditions: [{ type: 'Established', status: 'True' }] },
});

export const namespaceObject = (name: string): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Namespace',
  metadata: { name },
});

/** Turns a wanted object into what an earlier sync left in the cluster. */
export function asLive(random: Random, object: KubernetesObject): KubernetesObject {
  const { generateName: _, ...metadata } = object.metadata ?? {};
  const name = metadata.name ?? `old-${object.metadata?.generateName}`;
  const isClusterWide = ['Namespace', 'ClusterRole', 'CustomResourceDefinition'].includes(
    String(object.kind),
  );
  if (isClusterWide) delete metadata.namespace;
  else metadata.namespace ??= 'app';
  const finalizers = [
    ...(metadata.finalizers ?? []),
    ...(random.chance(0.3) ? ['argocd.argoproj.io/hook-finalizer'] : []),
  ];
  return {
    ...object,
    metadata: {
      ...metadata,
      name,
      uid: `${object.kind}-${name}`,
      resourceVersion: '7',
      ...(finalizers.length > 0 && { finalizers }),
      ...(random.chance(0.05) && finalizers.length > 0 && { deletionTimestamp: '2023-11-14T22:13:20Z' }),
      ...(random.chance(0.4) && {
        managedFields: [
          {
            manager: 'kubectl-client-side-apply',
            operation: random.pick(['Update', 'Apply'] as const),
            apiVersion: 'v1',
            fieldsType: 'FieldsV1',
            fieldsV1: { 'f:data': {} },
          },
        ],
      }),
    },
  };
}
