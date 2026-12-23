/** Scenarios for what the directories of the original's tests do not have. */
import { stringifyYamlDocuments } from '../../../src/yaml/index.ts';
import type { Scenario } from './scenario.ts';

/** Group of the scenarios with custom resource definitions. */
export const DEFINITIONS = 'definitions';

type Labels = Record<string, string>;

const object = (
  apiVersion: string,
  kind: string,
  name: string,
  annotations: Labels | undefined,
  rest: object,
) => ({
  apiVersion,
  kind,
  metadata: { name, ...(annotations && { annotations }) },
  ...rest,
});
const configMap = (name: string, data: Labels, annotations?: Labels) =>
  object('v1', 'ConfigMap', name, annotations, { data });
const secret = (name: string, stringData: Labels) => object('v1', 'Secret', name, undefined, { stringData });

const pod = (container: object = {}, spec: object = {}) => ({
  metadata: { labels: { app: 'web' } },
  spec: {
    terminationGracePeriodSeconds: 0,
    containers: [{ name: 'main', image: 'busybox:1.28', command: ['sleep', '3600'], ...container }],
    ...spec,
  },
});
const deployment = (name: string, container?: object, spec: object = {}, annotations?: Labels) =>
  object('apps/v1', 'Deployment', name, annotations, {
    spec: { replicas: 1, selector: { matchLabels: { app: 'web' } }, template: pod(container), ...spec },
  });
const job = (name: string, command: string, annotations?: Labels, spec: object = {}) =>
  object('batch/v1', 'Job', name, annotations, {
    spec: {
      backoffLimit: 0,
      template: pod({ command: ['sh', '-c', command] }, { restartPolicy: 'Never' }),
      ...spec,
    },
  });
const service = (name: string, spec: object = {}) =>
  object('v1', 'Service', name, undefined, {
    spec: { selector: { app: 'web' }, ports: [{ port: 80, targetPort: 8080 }], ...spec },
  });

const yaml = (...objects: object[]): string => stringifyYamlDocuments(objects);
const annotated = (name: string, value: string): Labels => ({ [`argocd.argoproj.io/${name}`]: value });
const hook = (phase: string, policy?: string): Labels => ({
  ...annotated('hook', phase),
  ...(policy && annotated('hook-delete-policy', policy)),
});
const wave = (number: number): Labels => annotated('sync-wave', String(number));

const automated = (options: object = {}) => ({ syncPolicy: { automated: { enabled: true, ...options } } });
const options = (...syncOptions: string[]) => ({ syncPolicy: { syncOptions } });

const A = configMap('a', { key: 'one' });
const B = configMap('b', { key: 'one' });

const automation: Scenario[] = [
  {
    name: 'auto-heal',
    files: { 'a.yaml': yaml(A, B), 'web.yaml': yaml(deployment('web')) },
    spec: {
      syncPolicy: { automated: { prune: true, selfHeal: true }, syncOptions: ['CreateNamespace=true'] },
    },
    steps: [
      {
        do: 'commit',
        files: { 'a.yaml': yaml(configMap('a', { key: 'two' }), configMap('c', { key: 'new' })) },
      },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'ConfigMap', name: 'a' },
        patch: { data: { key: 'mine' } },
      },
      { do: 'lose' },
      { do: 'commit', files: { 'a.yaml': null, 'web.yaml': null } },
      { do: 'delete' },
    ],
  },
  {
    name: 'auto-without-prune',
    files: { 'a.yaml': yaml(A), 'b.yaml': yaml(B) },
    spec: { syncPolicy: { automated: {}, syncOptions: ['CreateNamespace=true'] } },
    steps: [
      { do: 'commit', files: { 'b.yaml': null } },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'ConfigMap', name: 'a' },
        patch: { data: { key: 'mine' } },
      },
      { do: 'sync', sync: { prune: true } },
      { do: 'delete' },
    ],
  },
  {
    name: 'auto-allow-empty',
    files: { 'a.yaml': yaml(A) },
    spec: {
      syncPolicy: { automated: { prune: true, allowEmpty: true }, syncOptions: ['CreateNamespace=true'] },
    },
    steps: [{ do: 'commit', files: { 'a.yaml': null, 'README.md': 'nothing\n' } }, { do: 'delete' }],
  },
  {
    name: 'auto-disabled',
    files: { 'a.yaml': yaml(A) },
    spec: { syncPolicy: { automated: { enabled: false, prune: true } } },
    steps: [{ do: 'delete' }],
  },
  {
    name: 'auto-failing',
    files: { 'a.yaml': yaml(object('v1', 'ConfigMap', 'a', undefined, { data: { key: 5 } })) },
    spec: {
      syncPolicy: {
        automated: {},
        syncOptions: ['CreateNamespace=true'],
        retry: { limit: 2, backoff: { duration: '1s', factor: 2, maxDuration: '10s' } },
      },
    },
    steps: [{ do: 'commit', files: { 'a.yaml': yaml(A) } }, { do: 'delete' }],
  },
];

const syncOptions: Scenario[] = [
  {
    name: 'server-side-apply',
    files: { 'all.yaml': yaml(A, deployment('web'), service('web')) },
    spec: options('ServerSideApply=true', 'CreateNamespace=true'),
    steps: [
      { do: 'sync' },
      {
        do: 'edit',
        object: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'web' },
        patch: { spec: { replicas: 2 }, metadata: { labels: { other: 'yes' } } },
      },
      { do: 'sync' },
      { do: 'commit', files: { 'all.yaml': yaml(configMap('a', { other: 'key' }), service('web')) } },
      { do: 'sync', sync: { prune: true } },
      { do: 'delete' },
    ],
  },
  {
    name: 'server-side-diff',
    metadata: {
      annotations: annotated('compare-options', 'ServerSideDiff=true,IncludeMutationWebhook=true'),
    },
    files: { 'all.yaml': yaml(A, deployment('web'), service('web'), secret('s', { password: 'hidden' })) },
    spec: options('ServerSideApply=true', 'CreateNamespace=true'),
    steps: [
      { do: 'sync' },
      {
        do: 'edit',
        object: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'web' },
        patch: { spec: { replicas: 2 } },
      },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'Secret', name: 's' },
        patch: { data: { password: 'eHg=' } },
      },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'replace-and-force',
    files: { 'all.yaml': yaml(A, deployment('web'), service('web')) },
    steps: [
      { do: 'sync', sync: { syncOptions: ['CreateNamespace=true', 'Replace=true'] } },
      {
        do: 'commit',
        files: {
          'all.yaml': yaml(
            configMap('a', { key: 'two' }),
            deployment(
              'web',
              {},
              {
                selector: { matchLabels: { app: 'web', tier: 'x' } },
                template: {
                  ...pod(),
                  metadata: { labels: { app: 'web', tier: 'x' } },
                },
              },
            ),
            service('web'),
          ),
        },
      },
      { do: 'sync' },
      { do: 'sync', sync: { syncOptions: ['Replace=true'] } },
      { do: 'sync', sync: { syncStrategy: { apply: { force: true } } } },
      { do: 'delete' },
    ],
  },
  {
    name: 'annotated-options',
    files: {
      'all.yaml': yaml(
        configMap('kept', { a: 'b' }, annotated('sync-options', 'Prune=false')),
        configMap('undeleted', { a: 'b' }, annotated('sync-options', 'Delete=false')),
        configMap('replaced', { a: 'b' }, annotated('sync-options', 'Replace=true')),
        configMap('extraneous', { a: 'b' }, annotated('compare-options', 'IgnoreExtraneous')),
        configMap('last', { a: 'b' }, annotated('sync-options', 'PruneLast=true')),
        configMap('confirmed', { a: 'b' }, annotated('sync-options', 'Prune=confirm,Delete=confirm')),
        configMap('server-side', { a: 'b' }, annotated('sync-options', 'ServerSideApply=true')),
      ),
    },
    steps: [
      { do: 'sync' },
      { do: 'commit', files: { 'all.yaml': yaml(A) } },
      { do: 'sync', sync: { prune: true } },
      {
        do: 'patch',
        patch: {
          metadata: { annotations: annotated('deletion-approved', '2126-01-01T00:00:00Z') },
          status: { operationState: null },
        },
      },
      { do: 'delete' },
    ],
  },
  {
    name: 'selected-resources',
    files: { 'all.yaml': yaml(A, B, configMap('hook', {}, hook('PreSync'))) },
    steps: [
      { do: 'sync', sync: { resources: [{ kind: 'ConfigMap', name: 'a' }] } },
      { do: 'sync', sync: { dryRun: true } },
      { do: 'sync', sync: { resources: [{ kind: 'ConfigMap', name: 'missing' }] } },
      { do: 'sync', sync: { syncOptions: ['ApplyOutOfSyncOnly=true'] } },
      { do: 'delete' },
    ],
  },
  {
    name: 'namespace-metadata',
    files: { 'a.yaml': yaml(A) },
    spec: {
      syncPolicy: {
        syncOptions: ['CreateNamespace=true'],
        managedNamespaceMetadata: { labels: { team: 'one' }, annotations: { note: 'yes' } },
      },
    },
    steps: [
      { do: 'sync' },
      {
        do: 'patch',
        patch: {
          spec: { syncPolicy: { managedNamespaceMetadata: { labels: { team: 'two' }, annotations: null } } },
        },
      },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'ignored-differences',
    files: { 'all.yaml': yaml(deployment('web'), configMap('a', { key: 'one', other: 'two' })) },
    spec: {
      ignoreDifferences: [
        { group: 'apps', kind: 'Deployment', jsonPointers: ['/spec/replicas'] },
        { kind: 'ConfigMap', name: 'a', jqPathExpressions: ['.data.other'] },
        { kind: 'ConfigMap', managedFieldsManagers: ['someone'] },
      ],
      ...options('RespectIgnoreDifferences=true', 'CreateNamespace=true'),
    },
    steps: [
      { do: 'sync' },
      {
        do: 'edit',
        object: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'web' },
        patch: { spec: { replicas: 2 } },
      },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'ConfigMap', name: 'a' },
        patch: { data: { other: 'mine' } },
      },
      { do: 'sync' },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'ConfigMap', name: 'a' },
        patch: { data: { key: 'mine' } },
      },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'shared-resource',
    files: { 'a.yaml': yaml({ ...A, metadata: { name: 'a', namespace: 'default' } }) },
    spec: options('FailOnSharedResource=true'),
    steps: [{ do: 'sync' }, { do: 'sync' }, { do: 'delete' }],
  },
];

const hooks: Scenario[] = [
  {
    name: 'hook-phases',
    files: {
      'all.yaml': yaml(
        A,
        job('before', 'true', hook('PreSync', 'HookSucceeded')),
        job('during', 'true', hook('Sync', 'BeforeHookCreation')),
        job('after', 'true', { ...hook('PostSync', 'HookFailed'), ...wave(2) }),
        job('failed', 'true', hook('SyncFail', 'HookSucceeded')),
        {
          ...job('generated', 'true', hook('PostSync', 'BeforeHookCreation')),
          metadata: { generateName: 'generated-', annotations: hook('PostSync', 'BeforeHookCreation') },
        },
      ),
    },
    steps: [{ do: 'sync' }, { do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'hook-failure',
    files: {
      'all.yaml': yaml(
        A,
        job('before', 'exit 1', hook('PreSync', 'HookFailed')),
        job('failed', 'true', hook('SyncFail')),
      ),
    },
    steps: [
      { do: 'sync', retry: { limit: 1, backoff: { duration: '1s' } } },
      { do: 'commit', files: { 'all.yaml': yaml(A, job('after', 'exit 3', hook('PostSync'))) } },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'delete-hooks',
    files: {
      'all.yaml': yaml(
        A,
        job('before', 'true', hook('PreDelete', 'HookSucceeded')),
        job('after', 'true', { ...hook('PostDelete', 'HookSucceeded'), ...wave(1) }),
      ),
    },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'terminated',
    files: { 'all.yaml': yaml(A, job('slow', 'sleep 60', hook('PreSync'))) },
    steps: [{ do: 'terminate' }, { do: 'delete' }],
  },
  {
    name: 'waves',
    files: {
      'all.yaml': yaml(
        configMap('late', {}, wave(5)),
        configMap('early', {}, wave(-5)),
        deployment('web', {}, {}, wave(1)),
        object('batch/v1', 'Job', 'broken', wave(2), {
          spec: { backoffLimit: 0, template: pod({ command: ['false'] }, { restartPolicy: 'Never' }) },
        }),
      ),
    },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
];

const chart = {
  'chart/Chart.yaml': 'apiVersion: v2\nname: web\nversion: 1.2.3\nappVersion: "4"\n',
  'chart/values.yaml': 'color: blue\nnested:\n  list: [1, 2]\n',
  'chart/templates/all.yaml': `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}
data:
  color: {{ .Values.color }}
  nested: {{ .Values.nested | toJson | quote }}
  namespace: {{ .Release.Namespace }}
  version: {{ .Capabilities.KubeVersion.Version | quote }}
`,
  'values/red.yaml': 'color: red\n',
};

const sources: Scenario[] = [
  {
    name: 'several-sources',
    files: { ...chart, 'plain/a.yaml': yaml(A) },
    spec: {
      ...options('CreateNamespace=true'),
      sources: [
        {
          repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/several-sources',
          path: 'chart',
          targetRevision: 'main',
          helm: { valueFiles: ['$values/values/red.yaml'], parameters: [{ name: 'nested.x', value: 'y' }] },
        },
        {
          repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/several-sources',
          targetRevision: 'main',
          ref: 'values',
        },
        {
          repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/several-sources',
          path: 'plain',
          targetRevision: 'main',
          name: 'plain',
        },
      ],
    },
    steps: [
      { do: 'sync' },
      { do: 'commit', files: { 'values/red.yaml': 'color: green\n' } },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'helm-options',
    files: chart,
    spec: {
      source: {
        repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/helm-options',
        path: 'chart',
        targetRevision: 'main',
        helm: { releaseName: 'other', valuesObject: { color: 'pink' }, kubeVersion: '1.30' },
      },
      revisionHistoryLimit: 1,
    },
    steps: [
      { do: 'sync' },
      { do: 'patch', patch: { spec: { source: { helm: { valuesObject: { color: 'black' } } } } } },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
];

const problems: Scenario[] = [
  {
    name: 'missing-path',
    files: { 'a.yaml': yaml(A) },
    spec: {
      source: {
        repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/missing-path',
        path: 'nowhere',
        targetRevision: 'main',
      },
    },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'missing-revision',
    files: { 'a.yaml': yaml(A) },
    spec: {
      source: {
        repoURL: 'file:///tmp/argocd-typescript-e2e/repositories/missing-revision',
        path: '.',
        targetRevision: 'nowhere',
      },
    },
    steps: [{ do: 'sync', sync: { revision: 'nowhere' } }, { do: 'delete' }],
  },
  {
    name: 'missing-project',
    files: { 'a.yaml': yaml(A) },
    spec: { project: 'missing' },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'missing-cluster',
    files: { 'a.yaml': yaml(A) },
    spec: { destination: { name: 'missing', namespace: 'default' } },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'missing-namespace',
    files: { 'a.yaml': yaml(A) },
    steps: [{ do: 'sync', sync: { syncOptions: [] } }, { do: 'delete' }],
  },
  {
    name: 'broken-manifests',
    files: { 'a.yaml': 'kind: ConfigMap\napiVersion: v1\nmetadata: {name: [\n' },
    steps: [{ do: 'sync' }, { do: 'commit', files: { 'a.yaml': yaml(A) } }, { do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'invalid-objects',
    files: {
      'all.yaml': yaml(
        object('v1', 'Service', 'web', undefined, { spec: { ports: [{ port: 100_000 }] } }),
        configMap('Not_Valid', { a: 'b' }),
        object('apps/v1', 'Deployment', 'web', undefined, { spec: { replicas: 1, unknown: true } }),
        object('example.com/v1', 'Unknown', 'thing', undefined, {}),
      ),
    },
    steps: [{ do: 'sync' }, { do: 'sync', sync: { syncOptions: ['Validate=false'] } }, { do: 'delete' }],
  },
  {
    name: 'image-missing',
    files: {
      'web.yaml': yaml(
        deployment('web', { imagePullPolicy: 'Never', image: 'missing:1' }, { progressDeadlineSeconds: 5 }),
      ),
    },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
];

const projects: Scenario[] = [
  {
    name: 'restricted-project',
    files: {
      'all.yaml': yaml(A, secret('s', { a: 'b' }), object('v1', 'Namespace', 'e2e-other', undefined, {})),
    },
    project: {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: 'e2e-restricted-project' }],
      namespaceResourceBlacklist: [{ group: '', kind: 'Secret' }],
    },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'forbidden-source',
    files: { 'a.yaml': yaml(A) },
    project: { sourceRepos: ['https://example.com/*'], destinations: [{ server: '*', namespace: '*' }] },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'forbidden-destination',
    files: { 'a.yaml': yaml(A) },
    project: { sourceRepos: ['*'], destinations: [{ name: 'other', server: '', namespace: '*' }] },
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'sync-window',
    files: { 'a.yaml': yaml(A) },
    project: {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      syncWindows: [{ kind: 'deny', schedule: '* * * * *', duration: '1h', applications: ['*'] }],
    },
    spec: automated(),
    steps: [{ do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'orphans',
    files: { 'a.yaml': yaml(A) },
    project: {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      clusterResourceWhitelist: [{ group: '*', kind: '*' }],
      orphanedResources: { warn: true, ignore: [{ kind: 'ConfigMap', name: 'known*' }] },
    },
    steps: [
      { do: 'sync' },
      { do: 'create', objects: [configMap('stranger', {}), configMap('known-one', {}), deployment('web')] },
      { do: 'delete' },
    ],
  },
];

const kinds: Scenario[] = [
  {
    name: 'workloads',
    files: {
      'all.yaml': yaml(
        service('web'),
        service('headless', { clusterIP: 'None' }),
        service('outside', {
          type: 'ExternalName',
          externalName: 'example.com',
          selector: null,
          ports: null,
        }),
        service('balanced', { type: 'LoadBalancer' }),
        object('apps/v1', 'StatefulSet', 'db', undefined, {
          spec: { serviceName: 'headless', selector: { matchLabels: { app: 'web' } }, template: pod() },
        }),
        object('apps/v1', 'DaemonSet', 'agent', undefined, {
          spec: {
            selector: { matchLabels: { app: 'web' } },
            template: pod({ resources: { requests: { cpu: '0.01' } } }),
          },
        }),
        job('done', 'true'),
        object('batch/v1', 'CronJob', 'nightly', undefined, {
          spec: {
            schedule: '0 0 1 1 *',
            jobTemplate: { spec: { template: pod({}, { restartPolicy: 'OnFailure' }) } },
          },
        }),
        object('v1', 'Pod', 'single', undefined, pod()),
      ),
    },
    steps: [{ do: 'sync' }, { do: 'sync' }, { do: 'delete' }],
  },
  {
    name: 'policies-and-storage',
    files: {
      'all.yaml': yaml(
        object('v1', 'ServiceAccount', 'runner', undefined, {}),
        object('rbac.authorization.k8s.io/v1', 'Role', 'runner', undefined, {
          rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }],
        }),
        object('rbac.authorization.k8s.io/v1', 'RoleBinding', 'runner', undefined, {
          roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'runner' },
          subjects: [{ kind: 'ServiceAccount', name: 'runner' }],
        }),
        object('networking.k8s.io/v1', 'Ingress', 'web', undefined, {
          spec: {
            rules: [
              {
                host: 'example.com',
                http: {
                  paths: [
                    {
                      path: '/',
                      pathType: 'Prefix',
                      backend: { service: { name: 'web', port: { number: 80 } } },
                    },
                  ],
                },
              },
            ],
          },
        }),
        object('networking.k8s.io/v1', 'NetworkPolicy', 'web', undefined, {
          spec: { podSelector: {}, ingress: [{ from: [{ podSelector: {} }] }] },
        }),
        object('policy/v1', 'PodDisruptionBudget', 'web', undefined, {
          spec: { minAvailable: 1, selector: { matchLabels: { app: 'web' } } },
        }),
        object('autoscaling/v2', 'HorizontalPodAutoscaler', 'web', undefined, {
          spec: {
            maxReplicas: 3,
            scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web' },
            metrics: [
              {
                type: 'Resource',
                resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } },
              },
            ],
          },
        }),
        object('v1', 'PersistentVolumeClaim', 'data', undefined, {
          spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '0.5Gi' } } },
        }),
        object('v1', 'ResourceQuota', 'limits', undefined, {
          spec: { hard: { cpu: '1000m', memory: '1024Mi' } },
        }),
        object('v1', 'LimitRange', 'limits', undefined, {
          spec: { limits: [{ type: 'Container', default: { cpu: '0.5' }, defaultRequest: { cpu: '100m' } }] },
        }),
        secret('s', { password: 'hidden' }),
      ),
    },
    steps: [
      { do: 'sync' },
      {
        do: 'edit',
        object: { version: 'v1', kind: 'Secret', name: 's' },
        patch: { data: { password: 'eHg=' } },
      },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'definition-and-object',
    group: DEFINITIONS,
    files: {
      'all.yaml': yaml(
        object('apiextensions.k8s.io/v1', 'CustomResourceDefinition', 'things.e2e.example.com', undefined, {
          spec: {
            group: 'e2e.example.com',
            names: { plural: 'things', singular: 'thing', kind: 'Thing', listKind: 'ThingList' },
            scope: 'Namespaced',
            versions: [
              {
                name: 'v1',
                served: true,
                storage: true,
                schema: { openAPIV3Schema: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } },
              },
            ],
          },
        }),
        object(
          'e2e.example.com/v1',
          'Thing',
          'one',
          annotated('sync-options', 'SkipDryRunOnMissingResource=true'),
          {
            spec: { size: 1 },
          },
        ),
      ),
    },
    steps: [
      { do: 'sync', retry: { limit: 3, backoff: { duration: '1s' } } },
      {
        do: 'edit',
        object: { group: 'e2e.example.com', version: 'v1', kind: 'Thing', name: 'one' },
        patch: { spec: { size: 2, more: true } },
      },
      { do: 'sync' },
      { do: 'delete' },
    ],
  },
  {
    name: 'several-applications',
    files: {
      'all.yaml': yaml({
        apiVersion: 'argoproj.io/v1alpha1',
        kind: 'Application',
        metadata: { name: 'child', namespace: 'e2e-argocd' },
        spec: {
          project: 'default',
          destination: { name: 'k3s', namespace: 'e2e-several-applications' },
          source: {
            repoURL: 'file:///tmp/argocd-typescript-e2e/repository',
            path: 'config-map',
            targetRevision: 'main',
          },
        },
      }),
    },
    steps: [{ do: 'sync' }, { do: 'sync', sync: { prune: true } }, { do: 'delete' }],
  },
];

export const SPECIAL_SCENARIOS: readonly Scenario[] = [
  ...automation,
  ...syncOptions,
  ...hooks,
  ...sources,
  ...problems,
  ...projects,
  ...kinds,
];
