/** Applications, projects and settings that the scripted server of the tests knows. */
import { type Answers, Failure } from './scripted-server.ts';

const CREATED = '2024-03-01T10:20:30Z';
const REVISION = '3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c2b1a0';

/** An application whose source is a directory. */
export const guestbook = {
  metadata: {
    name: 'guestbook',
    namespace: 'argocd',
    creationTimestamp: CREATED,
    uid: 'b0a1',
    labels: { team: 'web', tier: 'front' },
    annotations: { 'example.com/owner': 'web' },
  },
  spec: {
    project: 'default',
    destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
    source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
  },
  status: {
    sync: {
      status: 'OutOfSync',
      revision: REVISION,
      comparedTo: {
        destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
        source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
      },
    },
    health: { status: 'Progressing', lastTransitionTime: CREATED },
    reconciledAt: CREATED,
    sourceType: 'Directory',
    summary: { images: ['example.com/guestbook:v1'], externalURLs: ['http://guestbook.example.com'] },
    resources: [
      {
        version: 'v1',
        kind: 'Service',
        namespace: 'guestbook',
        name: 'guestbook-ui',
        status: 'Synced',
        health: { status: 'Healthy' },
      },
      {
        group: 'apps',
        version: 'v1',
        kind: 'Deployment',
        namespace: 'guestbook',
        name: 'guestbook-ui',
        status: 'OutOfSync',
        health: { status: 'Progressing', message: 'Waiting for rollout to finish: 1 of 2 updated' },
      },
      {
        version: 'v1',
        kind: 'ConfigMap',
        namespace: 'guestbook',
        name: 'old-settings',
        status: 'OutOfSync',
        requiresPruning: true,
      },
    ],
    conditions: [
      {
        type: 'SharedResourceWarning',
        message: 'Service/guestbook-ui is part of another application',
        lastTransitionTime: CREATED,
      },
    ],
    history: [
      {
        id: 0,
        revision: '00112233445566778899aabbccddeeff00112233',
        deployedAt: CREATED,
        deployStartedAt: CREATED,
        source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
      },
      {
        id: 1,
        revision: REVISION,
        deployedAt: '2024-04-01T10:20:30Z',
        source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
      },
    ],
    operationState: {
      phase: 'Succeeded',
      message: 'successfully synced (all tasks run)',
      startedAt: '2024-04-01T10:20:00Z',
      finishedAt: '2024-04-01T10:20:30Z',
      retryCount: 1,
      operation: { sync: { revision: REVISION, syncStrategy: { hook: {} } }, retry: {} },
      syncResult: {
        revision: REVISION,
        source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
        resources: [
          {
            version: 'v1',
            kind: 'Service',
            namespace: 'guestbook',
            name: 'guestbook-ui',
            status: 'Synced',
            message: 'service/guestbook-ui unchanged',
            hookPhase: 'Running',
            syncPhase: 'Sync',
          },
          {
            group: 'batch',
            version: 'v1',
            kind: 'Job',
            namespace: 'guestbook',
            name: 'migrate',
            message: 'job.batch/migrate created',
            hookType: 'PreSync',
            hookPhase: 'Succeeded',
            syncPhase: 'PreSync',
          },
        ],
      },
    },
  },
};

/** An application with a Helm chart, automation and a hydrator-free single source. */
export const helmApp = {
  metadata: { name: 'metrics', namespace: 'argocd', creationTimestamp: CREATED, uid: 'b0a2' },
  spec: {
    project: 'platform',
    destination: { name: 'production', namespace: 'metrics' },
    source: {
      repoURL: 'https://charts.example.com',
      chart: 'metrics',
      targetRevision: '1.2.*',
      helm: {
        releaseName: 'metrics',
        valueFiles: ['values.yaml', 'values-prod.yaml'],
        parameters: [
          { name: 'image.tag', value: 'v3' },
          { name: 'annotations', value: '{"a":1}', forceString: true },
        ],
        values: 'replicas: 2\nservice:\n  port: 80\n',
        fileParameters: [{ name: 'config', path: 'files/config.yaml' }],
      },
    },
    syncPolicy: {
      automated: { prune: true, selfHeal: true },
      syncOptions: ['CreateNamespace=true', 'ServerSideApply=true'],
      retry: { limit: 3, backoff: { duration: '5s', factor: 2, maxDuration: '3m' } },
    },
    ignoreDifferences: [{ group: 'apps', kind: 'Deployment', jsonPointers: ['/spec/replicas'] }],
    info: [{ name: 'docs', value: 'https://docs.example.com' }],
    revisionHistoryLimit: 5,
  },
  status: {
    sync: { status: 'Synced', revision: '1.2.7' },
    health: { status: 'Healthy' },
    sourceType: 'Helm',
    summary: {},
  },
};

/** An application with two sources. */
export const multiSource = {
  metadata: { name: 'shop', namespace: 'team-a', creationTimestamp: CREATED, uid: 'b0a3' },
  spec: {
    project: 'team-a',
    destination: { server: 'https://cluster.example.com:6443', namespace: 'shop' },
    sources: [
      {
        repoURL: 'https://charts.example.com',
        chart: 'shop',
        targetRevision: '0.4.0',
        name: 'chart',
        helm: { valueFiles: ['$values/shop/values.yaml'] },
      },
      {
        repoURL: 'https://git.example.com/values.git',
        targetRevision: 'main',
        ref: 'values',
        name: 'values',
      },
      {
        repoURL: 'https://git.example.com/apps.git',
        path: 'shop/overlays/prod',
        targetRevision: 'release',
        kustomize: {
          namePrefix: 'prod-',
          nameSuffix: '-v1',
          version: 'v5.0.0',
          images: ['example.com/shop:v1', 'example.com/web=example.org/web:v2'],
          commonLabels: { app: 'shop' },
          replicas: [{ name: 'web', count: 3 }],
        },
      },
    ],
  },
  status: {
    sync: {
      status: 'Synced',
      revisions: ['0.4.0', REVISION, '99887766554433221100ffeeddccbbaa99887766'],
    },
    health: { status: 'Degraded', message: 'web is broken' },
    sourceTypes: ['Helm', '', 'Kustomize'],
    summary: {},
    history: [
      {
        id: 7,
        revisions: ['0.4.0', REVISION, '99887766554433221100ffeeddccbbaa99887766'],
        deployedAt: CREATED,
        sources: [
          { repoURL: 'https://charts.example.com', chart: 'shop', targetRevision: '0.4.0' },
          { repoURL: 'https://git.example.com/values.git', targetRevision: 'main', ref: 'values' },
          {
            repoURL: 'https://git.example.com/apps.git',
            path: 'shop/overlays/prod',
            targetRevision: 'release',
          },
        ],
      },
    ],
  },
};

/** An application whose manifests a hydrator writes. */
export const hydrated = {
  metadata: { name: 'dry', namespace: 'argocd', creationTimestamp: CREATED, uid: 'b0a4' },
  spec: {
    project: 'default',
    destination: { server: 'https://kubernetes.default.svc', namespace: 'dry' },
    sourceHydrator: {
      drySource: { repoURL: 'https://git.example.com/dry.git', path: 'app', targetRevision: 'main' },
      syncSource: { targetBranch: 'env/prod', path: 'app' },
      hydrateTo: { targetBranch: 'env/prod-next' },
    },
    syncPolicy: { automated: { enabled: false } },
  },
  status: { sync: { status: 'Unknown' }, health: { status: 'Missing' }, summary: {} },
};

/** An application with a plugin. */
export const pluginApp = {
  metadata: { name: 'plug', namespace: 'argocd', creationTimestamp: CREATED, uid: 'b0a5' },
  spec: {
    project: 'default',
    destination: { server: 'https://kubernetes.default.svc', namespace: 'plug' },
    source: {
      repoURL: 'https://git.example.com/apps.git',
      path: 'plug',
      ref: 'plug',
      plugin: {
        name: 'template',
        env: [
          { name: 'A', value: '1' },
          { name: 'B', value: '2' },
        ],
      },
    },
  },
  status: { sync: { status: 'Synced' }, health: { status: 'Healthy' }, summary: {} },
};

/** All applications. */
export const apps = [guestbook, helmApp, multiSource, hydrated, pluginApp];

/** Projects that the applications are in. */
export const projects = [
  {
    metadata: { name: 'default', namespace: 'argocd', creationTimestamp: CREATED },
    spec: {
      sourceRepos: ['*'],
      destinations: [{ server: '*', namespace: '*' }],
      clusterResourceWhitelist: [{ group: '*', kind: '*' }],
    },
    status: {},
  },
  {
    metadata: { name: 'platform', namespace: 'argocd', creationTimestamp: CREATED },
    spec: {
      description: 'Platform team',
      sourceRepos: ['https://charts.example.com', 'https://git.example.com/apps.git'],
      sourceNamespaces: ['team-a', 'team-b'],
      destinations: [
        { name: 'production', namespace: 'metrics' },
        { server: 'https://kubernetes.default.svc', namespace: 'kube-system' },
      ],
      destinationServiceAccounts: [
        { server: 'https://kubernetes.default.svc', namespace: 'web', defaultServiceAccount: 'deployer' },
        { server: '*', namespace: '*', defaultServiceAccount: 'argocd:other' },
      ],
      clusterResourceWhitelist: [
        { group: '', kind: 'Namespace' },
        { group: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'web-*' },
      ],
      clusterResourceBlacklist: [{ group: 'example.com', kind: 'Secret' }],
      namespaceResourceWhitelist: [{ group: 'apps', kind: 'Deployment' }],
      namespaceResourceBlacklist: [
        { group: '', kind: 'ResourceQuota' },
        { group: '', kind: 'LimitRange' },
      ],
      orphanedResources: {
        warn: true,
        ignore: [
          { kind: 'ConfigMap', name: 'kube-root-ca.crt' },
          { group: 'apps', kind: 'ReplicaSet' },
        ],
      },
      roles: [
        {
          name: 'deployer',
          description: 'Deploys things',
          policies: [
            'p, proj:platform:deployer, applications, sync, platform/*, allow',
            'p, proj:platform:deployer, applications, get, platform/*, allow',
            'p, proj:platform:deployer, applications, update, platform/web, deny',
          ],
          groups: ['example:platform', 'example:admins'],
          jwtTokens: [
            { iat: 1709288430, id: 'one' },
            { iat: 1709288431, exp: 1909288431, id: 'two' },
          ],
        },
        { name: 'viewer' },
        { name: 'auditor', groups: ['example:audit'] },
      ],
      signatureKeys: [{ keyID: 'D56C4FCA57A46444' }, { keyID: '4AEE18F83AFDEB23' }],
      syncWindows: [
        {
          kind: 'allow',
          schedule: '* * * * *',
          duration: '1h',
          applications: ['*'],
          manualSync: true,
          timeZone: 'UTC',
        },
        {
          kind: 'deny',
          schedule: '0 22 * * 1-5',
          duration: '30m',
          namespaces: ['web', 'default'],
          clusters: ['production'],
          timeZone: 'Europe/Berlin',
          andOperator: true,
          syncOverrun: true,
          description: 'Night',
        },
        { kind: 'allow', schedule: 'broken', duration: '1h' },
      ],
    },
    status: {
      jwtTokensByRole: {
        deployer: {
          items: [
            { iat: 1709288430, id: 'one' },
            { iat: 1709288431, exp: 1909288431, id: 'two' },
          ],
        },
      },
    },
  },
  {
    metadata: { name: 'signed', namespace: 'argocd', creationTimestamp: CREATED },
    spec: {
      sourceIntegrity: {
        git: {
          policies: [
            {
              repos: [{ url: 'https://git.example.com/*' }, { url: '!https://git.example.com/x' }],
              gpg: { mode: 'strict', keys: ['D56C4FCA57A46444', '4AEE18F83AFDEB23'] },
            },
            { repos: [], gpg: { mode: 'none', keys: [] } },
            { repos: [{ url: '*' }], gpg: { mode: 'head', keys: ['1111111111111111'] } },
          ],
        },
      },
      orphanedResources: {},
    },
  },
];

const byName = <T extends { metadata: { name: string } }>(
  items: readonly T[],
  name: unknown,
): T | undefined => items.find(({ metadata }) => metadata.name === name);

/** What the server says about a missing object. */
export const notFound = (type: string, name: unknown): Failure =>
  new Failure('NotFound', `${type}.argoproj.io "${name}" not found`);

const copy = <T>(value: T): T => structuredClone(value);

/** The answers that most commands need. */
export const answers: Answers = {
  'ApplicationService/List': () => ({ metadata: {}, items: apps }),
  'ApplicationService/Get': ({ name }) => copy(byName(apps, name)) ?? notFound('applications', name),
  'ProjectService/Get': ({ name }) => copy(byName(projects, name)) ?? notFound('appprojects', name),
  'ProjectService/GetDetailedProject': ({ name }) => {
    const project = byName(projects, name);
    if (project === undefined) return notFound('appprojects', name);
    const repositories = [
      { repo: 'https://git.example.com/apps.git' },
      { repo: 'https://charts.example.com' },
    ];
    const clusters = [{ server: 'https://production.example.com', name: 'production', config: {}, info: {} }];
    return name === 'default' ? { project } : { project, repositories, clusters };
  },
  'ProjectService/Update': ({ project }) => Object(project),
  'ProjectService/Create': ({ project }) => Object(project),
  'ProjectService/Delete': {},
  'ProjectService/DeleteToken': {},
  'GPGKeyService/List': { items: [{ keyID: 'D56C4FCA57A46444' }] },
  'ProjectService/List': () => ({ metadata: {}, items: projects }),
  'SettingsService/Get': () => ({
    url: 'https://argocd.example.com',
    appLabelKey: 'app.kubernetes.io/instance',
  }),
  'ClusterService/Get': ({ name, server }) => ({
    name: name || 'in-cluster',
    server: server || 'https://production.example.com',
    config: { tlsClientConfig: { insecure: false } },
    info: {},
  }),
  'VersionService/Version': () => ({ Version: 'v3.6.7' }),
};
