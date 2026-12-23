/** Random projects, windows and applications, compared with the answers of the original's functions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, AppProject, Cluster, InlineSyncWindow } from '../../src/api/types.ts';
import type { JsonObject } from '../../src/json/index.ts';
import {
  activeWindows,
  canSync,
  deriveServiceAccountToImpersonate,
  inactiveAllowWindows,
  isDestinationPermitted,
  isGroupKindNamePermitted,
  isSourcePermitted,
  matchingWindows,
  normalizeApplicationSpec,
  normalizeJwtTokens,
  type PermissionSource,
  validateManagedByUrl,
  validatePermissions,
  validateProject,
} from '../../src/project/index.ts';
import { causeText, StatusError } from '../../src/settings/status-error.ts';
import { compact, outcome } from '../settings/recorded.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const random = new Random(SEED);

/** `count` random elements, or a random number of them. */
const some = <T>(make: () => T, max = 3): T[] => Array.from({ length: random.int(max + 1) }, make);

function compare<Case>(
  name: string,
  op: string,
  count: number,
  generate: () => Case,
  ours: (input: Case) => unknown,
  theirs: (result: JsonObject) => unknown = (result) => result,
): void {
  const cases = Array.from({ length: count }, generate);
  const answers = originalAnswers(
    `project/${name}`,
    cases.map((p) => ({ op, p })),
    ORACLE,
  );
  cases.forEach((input, index) => {
    const answer = answers[index]!;
    assert.equal(answer.error, undefined, JSON.stringify(input));
    assert.deepEqual(
      compact(ours(input)),
      compact(theirs(answer.result as JsonObject)),
      JSON.stringify(input),
    );
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Sync windows

const ZONES = [
  '',
  'UTC',
  'Local',
  'Europe/Berlin',
  'America/New_York',
  'America/Sao_Paulo',
  'Asia/Kolkata',
  'Australia/Lord_Howe',
  'Pacific/Apia',
  'Africa/Cairo',
  'America/Havana',
  'Asia/Beirut',
  'Etc/GMT+5',
  'europe/berlin',
  'Mars/Base',
  '../UTC',
];

function cronField(min: number, max: number, names: readonly string[]): string {
  const value = () =>
    names.length > 0 && random.chance(0.3) ? random.pick(names) : String(min + random.int(max - min + 1));
  const element = (): string => {
    switch (random.int(10)) {
      case 0:
        return `${value()}-${value()}`;
      case 1:
        return `*/${1 + random.int(max)}`;
      case 2:
        return `${value()}/${1 + random.int(8)}`;
      case 3:
        return `${value()}-${value()}/${random.int(4)}`;
      case 4:
        return '*';
      case 5:
        return random.chance(0.1)
          ? random.pick(['?', 'x', '-1', '99', '1/2/3', '1-2-3', '+5', '', '1-', '1e1', '*/-2', '0'])
          : '*';
      default:
        return value();
    }
  };
  return random.chance(0.35) ? '*' : [element(), ...some(element, 2)].join(',');
}

function cron(): string {
  if (random.chance(0.02))
    return random.pick(['', ' ', '@daily', '* * *', '0 0 31 2 *', '0 0 29 2 *', ', * * * *', '* * * * * *']);
  const fields = [
    cronField(0, 59, []),
    cronField(0, 23, []),
    cronField(1, 31, []),
    cronField(1, 12, ['jan', 'FEB', 'Mar']),
    cronField(0, 6, ['sun', 'MON', 'Sat', 'xyz']),
  ];
  // The original hangs when it searches across the day that Samoa left out in 2011.
  const zone = random.pick(ZONES.filter((name) => name !== 'Pacific/Apia'));
  const prefix = random.chance(0.15) ? `${random.pick(['TZ=', 'CRON_TZ='])}${zone} ` : '';
  return prefix + fields.join(random.chance(0.05) ? '\t ' : ' ');
}

function duration(): string {
  if (random.chance(0.05))
    return random.pick([
      '',
      '1',
      '1x',
      '0',
      '-1h',
      '1.5h',
      '100000h',
      '1h30m',
      '.5s',
      '1d',
      '1m1m',
      '2540400h',
    ]);
  return random.pick([
    `${1 + random.int(90)}m`,
    `${1 + random.int(48)}h`,
    `${1 + random.int(300)}s`,
    '24h',
    '1h',
  ]);
}

const window = (): InlineSyncWindow => ({
  kind: random.chance(0.02) ? 'other' : random.pick(['allow', 'deny']),
  schedule: cron(),
  duration: duration(),
  ...(random.chance(0.5) && { timeZone: random.pick(ZONES) }),
  ...(random.chance(0.4) && { manualSync: true }),
  ...(random.chance(0.4) && { syncOverrun: true }),
});

/** Days on which clocks change somewhere, and some others. */
const DAYS = [
  '2024-03-31',
  '2024-10-27',
  '2024-03-10',
  '2024-11-03',
  '2024-02-29',
  '2023-12-31',
  '2025-04-06',
  '2024-04-26',
  '2018-11-04',
  '2011-12-29',
];

function instant(): string {
  const day = Date.parse(`${random.pick(DAYS)}T00:00:00Z`);
  const offset = random.int(2 * 86_400) - 43_200;
  // Often on a full minute, where windows begin and end.
  return new Date(day + (random.chance(0.6) ? Math.round(offset / 60) * 60 : offset) * 1000).toISOString();
}

test('sync windows are open at the same times', () => {
  compare(
    'windows',
    'windows',
    8000,
    () => {
      const Now = instant();
      return {
        Windows: [window(), ...some(window)],
        Now,
        At: random.chance(0.5) ? Now : instant(),
        Manual: random.chance(0.3),
        ...(random.chance(0.6) && {
          Started: new Date(Date.parse(Now) - random.int(7200) * 1000).toISOString(),
        }),
      };
    },
    ({ Windows, Now, At, Manual, Started }) => {
      const now = new Date(Now);
      const options = { at: new Date(At), now };
      const [active, activeError] = outcome(() => activeWindows(Windows, options));
      const [inactive, inactiveError] = outcome(() => inactiveAllowWindows(Windows, options));
      const question = { isManual: Manual, startedAt: Started ? new Date(Started) : undefined, now };
      const [allowed, allowedError] = outcome(() => canSync(Windows, question));
      return { active, activeError, inactive, inactiveError, allowed, allowedError };
    },
  );
});

const NAMES = [
  'guestbook',
  'guestbook-ui',
  'web',
  'prod',
  '*',
  'guest*',
  '*-ui',
  '{web,prod}',
  'we?',
  '',
  '[w]eb',
];

const application = (): Application =>
  ({
    metadata: { name: random.pick(NAMES.slice(0, 4)), namespace: random.pick(['argocd', 'team-a', '']) },
    spec: {
      project: random.pick(['', 'default', 'demo']),
      destination: {
        ...(random.chance(0.6) && { server: random.pick(SERVERS) }),
        ...(random.chance(0.4) && { name: random.pick(CLUSTER_NAMES) }),
        ...(random.chance(0.8) && { namespace: random.pick(NAMES.slice(0, 4)) }),
      },
    },
  }) as Application;

const SERVERS = [
  'https://kubernetes.default.svc',
  'https://prod.example.com',
  'https://test.example.com:6443',
  'https://prod.example.com//',
];
const CLUSTER_NAMES = ['in-cluster', 'prod', 'test', 'web'];

test('windows apply to the same applications', () => {
  compare(
    'matches',
    'matches',
    1500,
    () => ({
      Windows: some(
        (): InlineSyncWindow => ({
          kind: 'allow',
          ...(random.chance(0.5) && { applications: some(() => random.pick(NAMES), 2) }),
          ...(random.chance(0.5) && { namespaces: some(() => random.pick(NAMES), 2) }),
          ...(random.chance(0.5) && {
            clusters: some(
              () => random.pick([...SERVERS, ...CLUSTER_NAMES, '*', 'https://*.example.com']),
              2,
            ),
          }),
          ...(random.chance(0.5) && { andOperator: true }),
        }),
        4,
      ),
      Apps: some(application, 6),
    }),
    ({ Windows, Apps }) =>
      Apps.map((app) => {
        const matching = matchingWindows(Windows, app);
        return matching.length > 0 ? matching : null;
      }),
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Permissions

const URLS = [
  'https://git.example.com/team/app',
  'https://git.example.com/team/app.git',
  'HTTPS://git.example.com/Team/App/',
  'git@git.example.com:team/app.git',
  'ssh://git@git.example.com/team/app',
  'https://charts.example.com',
  'oci://registry.example.com/charts',
  'https://user:pw@git.example.com/team/app',
  '',
];
const URL_PATTERNS = [
  ...URLS,
  '*',
  'https://git.example.com/*',
  'https://git.example.com/**',
  'https://git.example.com/*/app',
  'git@git.example.com:*/*',
  '{https,ssh}://**',
  ' https://git.example.com/team/app ',
  ':bad',
  '[',
];
const deny = (pattern: string): string => (random.chance(0.25) ? `!${pattern}` : pattern);

const destination = () => ({
  ...(random.chance(0.7) && { server: deny(random.pick([...SERVERS, '*', 'https://*.example.com', '['])) }),
  ...(random.chance(0.5) && { name: deny(random.pick([...CLUSTER_NAMES, '*', 'p*'])) }),
  ...(random.chance(0.9) && { namespace: deny(random.pick(NAMES)) }),
});

const KINDS = ['Deployment', 'Service', 'Namespace', 'ClusterRole', '*', '[A-C]*', 'Name?pace', '['];
const GROUPS = ['', 'apps', 'rbac.authorization.k8s.io', '*', '*.k8s.io'];
const groupKind = () => ({ group: random.pick(GROUPS), kind: random.pick(KINDS) });
const namedKind = () => ({
  ...groupKind(),
  ...(random.chance(0.4) && { name: random.pick(['web', 'team-*', '*', 'team-a']) }),
});

const permissions = () => ({
  sourceRepos: some(() => deny(random.pick(URL_PATTERNS))),
  destinations: some(destination),
  ...(random.chance(0.3) && { permitOnlyProjectScopedClusters: true }),
  ...(random.chance(0.6) && { namespaceResourceWhitelist: some(groupKind) }),
  ...(random.chance(0.6) && { namespaceResourceBlacklist: some(groupKind) }),
  ...(random.chance(0.8) && { clusterResourceWhitelist: some(namedKind) }),
  ...(random.chance(0.6) && { clusterResourceBlacklist: some(namedKind) }),
});

const cluster = (): Cluster =>
  ({
    server: random.pick(SERVERS.slice(0, 3)),
    name: random.pick([...CLUSTER_NAMES, '']),
    config: { tlsClientConfig: { insecure: false } },
    ...(random.chance(0.5) && { project: 'demo' }),
  }) as Cluster;

test('projects allow the same sources, destinations and resources', () => {
  compare(
    'permits',
    'permits',
    4000,
    () => ({
      Project: { metadata: { name: 'demo' }, spec: permissions() } as AppProject,
      Clusters: some(cluster),
      Sources: some(() => random.pick(URLS), 6),
      Targets: some(
        () => ({ Cluster: cluster(), Namespace: random.pick(['web', 'prod', '', 'guestbook']) }),
        6,
      ),
      Kinds: some(
        () => [
          random.pick(GROUPS.slice(0, 3)),
          random.pick(KINDS.slice(0, 4)),
          random.pick(['web', 'team-a', 'other']),
          random.pick(['', 'namespaced']),
        ],
        6,
      ),
    }),
    ({ Project, Clusters, Sources, Targets, Kinds }) => [
      ...Sources.map((repoURL) => isSourcePermitted(Project, { repoURL })),
      ...Targets.map((target) =>
        isDestinationPermitted(Project, target.Cluster, target.Namespace, () => Clusters),
      ),
      ...Kinds.map(([group = '', kind = '', name = '', namespaced]) =>
        isGroupKindNamePermitted(Project, { group, kind }, name, namespaced !== ''),
      ),
    ],
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Validation

const POLICIES = [
  'p, proj:demo:dev, applications, get, demo/*, allow',
  'p, proj:demo:dev, applications, sync, demo/team-a/web, deny',
  'p,proj:demo:dev,logs,get,demo/*,allow',
  'p, proj:demo:other, applications, get, demo/*, allow',
  'p, proj:demo:dev, projects, get, demo/*, allow',
  'p, proj:demo:dev, applications, fly, demo/*, allow',
  'p, proj:demo:dev, applications, xaction/y, demo/*, allow',
  'p, proj:demo:dev, applications, get, demo2/*, allow',
  'p, proj:demo:dev, applications, get, demo/a b, allow',
  'p, proj:demo:dev, applications, get, demo/a/b/c, allow',
  'p, proj:demo:dev, applications, get, demo/*, maybe',
  'g, proj:demo:dev, applications, get, demo/*, allow',
  'p, proj:demo:dev, applications',
];
const GROUPS_OF_USERS = [
  'team',
  'org:team',
  '"a,b"',
  'a,b',
  '',
  ' ',
  ' team',
  'team ',
  '"',
  '""',
  'a"b',
  'a\tb',
  '\u00a0team',
  'é',
];

const role = () => ({
  name: random.chance(0.8) ? 'dev' : random.pick(['ops', 'a_b-c', '-x', 'x-', 'a b', '', 'é']),
  ...(random.chance(0.6) && {
    policies: some(() => (random.chance(0.7) ? random.pick(POLICIES.slice(0, 3)) : random.pick(POLICIES)), 2),
  }),
  ...(random.chance(0.6) && {
    groups: some(() => random.pick(random.chance(0.7) ? GROUPS_OF_USERS.slice(0, 3) : GROUPS_OF_USERS), 2),
  }),
});

const serviceAccount = () => ({
  server: random.pick([...SERVERS, '*', '!x', '[', 'https://*.example.com']),
  ...(random.chance(0.8) && { namespace: random.pick([...NAMES.slice(0, 9), '!x', '[']) }),
  defaultServiceAccount: random.chance(0.8)
    ? 'deployer'
    : random.pick(['', '  ', 'a*', 'a/b', 'ns:deployer', 'a{b}', 'a\\b']),
});

const windowToValidate = (): InlineSyncWindow => ({
  ...window(),
  ...(random.chance(0.9) && { applications: ['web'] }),
  ...(random.chance(0.2) && { description: 'é'.repeat(random.pick([10, 127, 128])) }),
});

test('project validation finds the same problem', () => {
  compare(
    'validate',
    'validateProject',
    6000,
    () => {
      const windows = some(windowToValidate, 1);
      return {
        metadata: { name: 'demo' },
        spec: {
          sourceRepos: random.chance(0.3) ? some(() => random.pick(['a', 'b', 'c', 'd', '!*']), 2) : [],
          sourceNamespaces: random.chance(0.3) ? some(() => random.pick(['a', 'b', 'c', 'd']), 2) : [],
          destinations: random.chance(0.4)
            ? some(destination, 2)
            : random.chance(0.05)
              ? [{ name: '!*' }]
              : [],
          roles: random.chance(0.6) ? some(role, 2) : [],
          syncWindows: random.chance(0.4) ? [...windows, ...(random.chance(0.1) ? windows : [])] : [],
          destinationServiceAccounts: random.chance(0.5) ? some(serviceAccount, 2) : [],
        },
      } as AppProject;
    },
    (project) => {
      try {
        return { project: validateProject(project) };
      } catch (error) {
        return { error: withoutHash(causeText(error)) };
      }
    },
    ({ project, error }) => (error === '' ? { project } : { error: withoutHash(String(error)) }),
  );
});

/** The hash of a window has no meaning and differs from the original. */
const withoutHash = (message: string): string => message.replace(/hash=\d+/, 'hash=…');

test('tokens of projects are brought into the same form', () => {
  // All tokens have another time, because the original leaves the order of equal ones to chance.
  const tokens = () => {
    const times = [1, 2, 3, 4, 5].filter(() => random.chance(0.4));
    return times.map((iat) => ({
      iat,
      ...(random.chance(0.3) && { exp: iat + 100 }),
      ...(iat % 2 === 0 && { id: `token-${iat}` }),
    }));
  };
  compare(
    'tokens',
    'normalizeTokens',
    2000,
    () => {
      const names = ['dev', 'ops', '__proto__'].filter(() => random.chance(0.6));
      const roles = names.map((name) => ({ name, ...(random.chance(0.8) && { jwtTokens: tokens() }) }));
      const inStatus = ['dev', 'ops', 'old'].filter(() => random.chance(0.5));
      return {
        metadata: { name: 'demo' },
        spec: { roles },
        ...(random.chance(0.8) && {
          status: {
            jwtTokensByRole: Object.fromEntries(inStatus.map((name) => [name, { items: tokens() }])),
          },
        }),
      } as AppProject;
    },
    (project) => {
      const { project: normalized, isChanged } = normalizeJwtTokens(project);
      return { project: normalized, changed: isChanged };
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Applications

const helm = () =>
  random.pick([
    {},
    { valueFiles: [] },
    { valueFiles: ['a.yaml', 'b.yaml'], parameters: [{ name: 'a', value: 'b', forceString: true }] },
    { valuesObject: {} },
    { valuesObject: { b: [1, 'x: y'], a: { c: 1.5, d: null } } },
    { skipCrds: false },
    { apiVersions: ['v1'], fileParameters: [{ name: 'a', path: 'b' }] },
  ]);
const kustomize = () =>
  random.pick([
    {},
    { commonLabels: {} },
    {
      commonLabels: { b: '1', a: '2' },
      replicas: [
        { name: 'web', count: 3 },
        { name: 'x', count: '50%' },
      ],
    },
    { forceCommonLabels: true },
    {
      images: ['web=web:2'],
      patches: [{ path: 'p.yaml', target: { kind: 'Deployment' }, options: { b: true, a: false } }],
    },
  ]);
const directory = () =>
  random.pick([
    {},
    { recurse: false, jsonnet: {} },
    { exclude: 'a', include: 'b', recurse: false },
    { exclude: 'a' },
    { include: 'b', jsonnet: { libs: [] } },
    { recurse: true, jsonnet: { extVars: [{ name: 'a', value: 'b' }] } },
    { disableExtensionFilter: true },
  ]);
const plugin = () =>
  random.pick([
    {},
    { name: 'cmp', env: [{ name: 'a', value: 'b' }] },
    {
      parameters: [
        { name: 'a', string: 'x' },
        { name: 'b', array: ['x', 'y'] },
        { name: 'c', map: { x: 'y' } },
      ],
    },
  ]);
const options = () => ({
  ...(random.chance(0.3) && { helm: helm() }),
  ...(random.chance(0.3) && { kustomize: kustomize() }),
  ...(random.chance(0.3) && { directory: directory() }),
  ...(random.chance(0.2) && { plugin: plugin() }),
});

const source = () => ({
  repoURL: random.chance(0.9) ? random.pick(URLS) : '',
  ...(random.chance(0.7) && { path: 'guestbook' }),
  ...(random.chance(0.2) && { chart: 'guestbook' }),
  ...(random.chance(0.2) && { ref: 'values' }),
  ...(random.chance(0.5) && { targetRevision: 'HEAD' }),
  ...(random.chance(0.1) && { name: 'main', tagPrefix: 'v' }),
  ...options(),
});

const hydrator = () => ({
  drySource: {
    repoURL: random.chance(0.9) ? random.pick(URLS) : '',
    path: 'guestbook',
    targetRevision: 'HEAD',
    ...options(),
  },
  syncSource: {
    targetBranch: random.chance(0.9) ? 'env/dev' : '',
    path: 'guestbook',
    ...(random.chance(0.4) && { repoURL: random.pick(URLS) }),
  },
  ...(random.chance(0.4) && { hydrateTo: { targetBranch: random.chance(0.7) ? 'env/dev-next' : '' } }),
});

const syncPolicy = () =>
  random.pick([
    {},
    { syncOptions: [] },
    { syncOptions: ['CreateNamespace=true'] },
    { automated: {} },
    { retry: { limit: 1 } },
    { managedNamespaceMetadata: {} },
  ]);

function applicationWithSources(): Application {
  const app = application();
  const { spec } = app;
  if (random.chance(0.8)) spec.source = source() as never;
  if (random.chance(0.4)) spec.sources = some(source) as never;
  if (random.chance(0.2)) spec.sourceHydrator = hydrator() as never;
  if (random.chance(0.4)) spec.syncPolicy = syncPolicy();
  if (random.chance(0.2)) {
    const url = random.pick(['', 'https://argocd.example.com', 'ftp://x', 'x', ':bad', 'http://a b']);
    app.metadata.annotations = { 'argocd.argoproj.io/managed-by-url': url };
  }
  return app;
}

test('application specs have the same problems and the same normal form', () => {
  compare(
    'applications',
    'validateApp',
    4000,
    () => ({
      App: applicationWithSources(),
      Project: {
        metadata: { name: 'demo' },
        spec: {
          ...permissions(),
          ...(random.chance(0.6) && { sourceRepos: ['*'] }),
          ...(random.chance(0.6) && { destinations: [{ server: '*', namespace: '*' }] }),
          destinationServiceAccounts: some(serviceAccount, 4),
        },
      } as AppProject,
      Clusters: some(cluster, 4),
    }),
    ({ App, Project, Clusters }) => {
      const clusters: PermissionSource = {
        getCluster(server) {
          const found = Clusters.find((candidate) => candidate.server === server);
          if (found) return found;
          throw new StatusError('NotFound', `cluster "${server}" not found`);
        },
        getClusterServersByName: (name) =>
          Clusters.filter((c) => c.name === name).map(({ server }) => server),
        getProjectClusters: (project) => Clusters.filter((c) => c.project === project),
      };
      const [first] = Clusters;
      const [user = '', userError] = first
        ? outcome(() => deriveServiceAccountToImpersonate(Project, App, first))
        : ['', ''];
      return {
        conditions: validatePermissions(App.spec, Project, clusters),
        managedBy: validateManagedByUrl(App),
        spec: normalizeApplicationSpec(App.spec),
        user,
        userError,
      };
    },
  );
});
