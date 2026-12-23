/** Requests to the webhook handler with the applications that they may concern. */
import type {
  Application,
  ApplicationSource,
  ApplicationSpec,
  AppProject,
  Repository,
} from '../../src/api/types.ts';
import type { WebhookSecrets } from '../../src/settings/index.ts';
import * as send from './payloads.ts';
import { AFTER, BEFORE, REPOSITORY, type TestRequest } from './payloads.ts';

export interface WebhookCase {
  name: string;
  secrets: Partial<WebhookSecrets>;
  appNamespaces: string[];
  maxBytes?: number;
  applications: Application[];
  projects: AppProject[];
  repositories: Repository[];
  /** Sources whose manifests are in the cache. */
  cached: { application: string; source: number; revision: string }[];
  /** What the API of Bitbucket answers, by URL. A number after `#` is the position of a page. */
  http: Record<string, { status: number; body: unknown }>;
  request: TestRequest;
}

const cases: WebhookCase[] = [];

function add(name: string, request: TestRequest, rest: Partial<WebhookCase> = {}): void {
  cases.push({
    name,
    secrets: {},
    appNamespaces: [],
    applications: [application('guestbook')],
    projects: [],
    repositories: [],
    cached: [],
    http: {},
    request,
    ...rest,
  });
}

const source = (rest: Partial<ApplicationSource> = {}): ApplicationSource => ({
  repoURL: REPOSITORY,
  path: 'deploy',
  ...rest,
});

function application(
  name: string,
  spec: Partial<ApplicationSpec> = { source: source() },
  { namespace = 'argocd', paths }: { namespace?: string; paths?: string } = {},
): Application {
  const annotations = { 'argocd.argoproj.io/manifest-generate-paths': paths ?? '' };
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: { name, namespace, ...(paths !== undefined && { annotations }) },
    spec: {
      project: '',
      destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
      ...spec,
    },
    status: {},
  };
}

const project = (name: string, spec: Partial<AppProject['spec']> = {}): AppProject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name, namespace: 'argocd' },
  spec: { sourceRepos: ['*'], destinations: [{ server: '*', namespace: '*' }], ...spec },
});

// Every sender

const SENDERS: Record<string, TestRequest> = {
  GitHub: send.gitHubPush(),
  GitLab: send.gitLabPush(),
  'GitLab tag': send.gitLabTag(),
  Gogs: send.gogsPush(),
  'Azure DevOps': send.azurePush(),
  Bitbucket: send.bitbucketPush(),
  'Bitbucket Server': send.bitbucketServerPush(),
  GHCR: send.gitHubPackage(),
  Harbor: send.harborPush(),
  'Docker Hub': send.dockerHubPush(),
};
const registries = { harbor: send.HARBOR_SECRET, dockerHub: send.DOCKER_HUB_SECRET };

for (const [name, request] of Object.entries(SENDERS)) {
  add(`${name}: event`, request, { secrets: registries });
  add(`${name}: other method`, { ...request, method: 'GET', body: '' }, { secrets: registries });
  add(`${name}: other method with a body`, { ...request, method: 'PUT' }, { secrets: registries });
  add(`${name}: too large`, request, { maxBytes: 100, secrets: registries });
  for (const body of ['', '{', '[]', 'null', '"x"', '{}', '{"a":1} x', '{"ref":1}', '\u0000'])
    add(`${name}: body ${JSON.stringify(body)}`, send.withBody(request, body), { secrets: registries });
}
add('no sender', send.request({}, {}));
add('no sender, GET', send.request({}, '', { method: 'GET' }));
add('GitHub: unknown event', send.withHeaders(send.gitHubPush(), { 'X-GitHub-Event': 'foobar' }));
add('GitHub: ping', send.request({ 'X-GitHub-Event': 'ping' }, { zen: 'Simple', hook_id: 1 }));
add('GitHub: pull request', send.request({ 'X-GitHub-Event': 'pull_request' }, { action: 'opened' }));
add('GitLab: merge request', send.request({ 'X-Gitlab-Event': 'Merge Request Hook' }, {}));
add('GitLab: unknown', send.request({ 'X-Gitlab-Event': 'Pipeline Hook' }, {}));
for (const kind of [
  { object_kind: 'push' },
  { event_name: 'push' },
  { event_name: 'tag_push' },
  { object_kind: 'merge_request' },
  { event_name: 'project_create' },
  { event_name: 'user_update_for_team' },
  { event_name: 'repository_update' },
  { object_kind: 1 },
  {},
])
  add(`GitLab: system hook ${JSON.stringify(kind)}`, send.gitLabSystemHook(kind));
add('Gogs: other event', send.withHeaders(send.gogsPush(), { 'X-Gogs-Event': 'create' }));
add('Gogs: no repository', send.withBody(send.gogsPush(), '{"ref":"refs/heads/main"}'));
add(
  'Azure DevOps: no updates',
  send.withBody(send.azurePush(), '{"eventType":"git.push","resource":{"refUpdates":[]}}'),
);
for (const eventType of ['git.pullrequest.created', 'build.complete', 'x'])
  add(`Azure DevOps: ${eventType}`, send.withBody(send.azurePush(), JSON.stringify({ eventType })));
add('Bitbucket: other event', send.withHeaders(send.bitbucketPush(), { 'X-Event-Key': 'repo:fork' }));
add('Bitbucket: no event', send.request({ 'X-Hook-UUID': 'a' }, {}));
add('Bitbucket: no changes', send.withBody(send.bitbucketPush(), '{"push":{"changes":[]}}'));
add('Bitbucket Server: ping', send.request({ 'X-Event-Key': 'diagnostics:ping' }, ''));
add('Bitbucket Server: other event', send.request({ 'X-Event-Key': 'pr:opened' }, {}));
for (const clone of [
  'boom',
  [],
  [1, null, { name: 'http', href: [] }],
  [{ name: 'http', href: `${REPOSITORY}.git` }],
])
  add(`Bitbucket Server: links ${JSON.stringify(clone)}`, send.bitbucketServerPush({}, clone));
add(
  'Bitbucket Server: only ssh',
  send.bitbucketServerPush({}, [{ name: 'ssh', href: 'ssh://git@git.example.com:7999/team/guestbook.git' }]),
);

// Secrets

const SECRET = 'größe and "quotes"';
const secrets = {
  github: SECRET,
  gogs: SECRET,
  bitbucketServer: SECRET,
  gitlab: 'token',
  bitbucketUuid: send.BITBUCKET_UUID,
};
const signatures: [string, TestRequest, string, string][] = [
  ['GitHub', send.gitHubPush(), 'X-Hub-Signature-256', 'sha256='],
  ['GHCR', send.gitHubPackage(), 'X-Hub-Signature-256', 'sha256='],
  ['Gogs', send.gogsPush(), 'X-Gogs-Signature', ''],
  ['Bitbucket Server', send.bitbucketServerPush(), 'X-Hub-Signature', 'sha256='],
];
for (const [name, request, header, prefix] of signatures) {
  add(`${name}: signed`, send.signed(request, header, SECRET, prefix), { secrets });
  add(`${name}: signed with another prefix`, send.signed(request, header, SECRET, prefix ? '' : 'sha256='), {
    secrets,
  });
  add(`${name}: signed with another secret`, send.signed(request, header, 'other', prefix), { secrets });
  add(`${name}: not signed`, request, { secrets });
  add(
    `${name}: signed for another body`,
    send.withBody(send.signed(request, header, SECRET, prefix), '{"a":1}'),
    { secrets },
  );
  add(`${name}: signature that nobody asked for`, send.withHeaders(request, { [header]: 'sha256=x' }));
}
for (const token of ['token', 'wrong', '']) {
  const request = send.withHeaders(send.gitLabPush(), { 'X-Gitlab-Token': token });
  add(`GitLab: token "${token}"`, request, { secrets });
  add(`GitLab: token "${token}" without a secret`, request);
}
add('Bitbucket: right hook', send.bitbucketPush(), { secrets: { bitbucketUuid: send.BITBUCKET_UUID } });
add('Bitbucket: wrong hook', send.withHeaders(send.bitbucketPush(), { 'X-Hook-UUID': 'x' }), { secrets });
const basic = (login: string): string => `Basic ${Buffer.from(login).toString('base64')}`;
for (const authorization of [
  basic('user:pass'),
  basic('user:x'),
  basic('user'),
  basic('pass:user'),
  'Basic %%',
  'Bearer x',
  '',
])
  add(
    `Azure DevOps: ${authorization}`,
    send.withHeaders(send.azurePush(), { Authorization: authorization }),
    {
      secrets: { azureDevOpsUsername: 'user', azureDevOpsPassword: 'pass' },
    },
  );
for (const authorization of [send.HARBOR_SECRET, 'x', ''])
  for (const harbor of [send.HARBOR_SECRET, ''])
    add(
      `Harbor: "${authorization}" for "${harbor}"`,
      send.withHeaders(send.harborPush(), { Authorization: authorization }),
      {
        secrets: { harbor },
      },
    );
for (const [query, authorization] of [
  ['type=dockerhub', ''],
  ['type=dockerhub', send.DOCKER_HUB_SECRET],
  ['type=dockerhub&secret=x', ''],
  ['type=dockerhub&secret=x', send.DOCKER_HUB_SECRET],
  ['type=dockerhub&secret=docker%20hub%2Bsecret', 'x'],
  ['type=dockerhub&secret=docker+hub%2Bsecret', ''],
  ['type=other&secret=docker+hub%2Bsecret', ''],
  ['secret=docker+hub%2Bsecret', ''],
] as const) {
  const request = {
    ...send.dockerHubPush(),
    url: `/api/webhook?${query}`,
    headers: authorization ? { Authorization: authorization } : {},
  };
  add(`Docker Hub: ${query} "${authorization}"`, request, { secrets: registries });
  add(`Docker Hub: ${query} "${authorization}" without a secret`, request);
}

// Which revisions concern an application

const targets = [
  undefined,
  'HEAD',
  'main',
  'refs/heads/main',
  'refs/tags/main',
  'x',
  'has/slashes',
  'refs/heads/has/slashes',
  '1.*',
  'refs/tags/1.*',
  '>=1.0.0 <2.0.0',
  'three/part/rev',
  'refs/heads/refs/heads/x',
  'refs/heads/refs/tags/x',
  'refs/heads/x',
  '*',
  'main HEAD',
];
const byTarget = targets.map((targetRevision, index) =>
  application(`app-${index}`, { source: source(targetRevision === undefined ? {} : { targetRevision }) }),
);
const refs = ['main', 'has/slashes', 'x', '1.1.0', 'v1.2.3', '2.0.0', '1.0.0-rc1', 'rev'];
for (const branch of refs)
  for (const defaultBranch of ['main', 'x']) {
    const ref = `refs/heads/${branch}`;
    const all = { applications: byTarget };
    add(`GitHub: ${ref}, default ${defaultBranch}`, send.gitHubPush({ ref, defaultBranch }), all);
    add(
      `GitLab: tag ${branch}, default ${defaultBranch}`,
      send.gitLabTag({ ref: `refs/tags/${branch}`, defaultBranch }),
      all,
    );
    add(`Gogs: ${ref}, default ${defaultBranch}`, send.gogsPush({ ref, defaultBranch }), all);
    add(`Azure DevOps: ${ref}, default ${defaultBranch}`, send.azurePush({ ref, defaultBranch }), all);
  }
for (const ref of [...refs, 'refs/heads/x', 'refs/tags/x']) {
  add(`Bitbucket: ${ref}`, send.bitbucketPush({ ref }), { applications: byTarget });
  add(`Bitbucket Server: ${ref}`, send.bitbucketServerPush({ ref }), { applications: byTarget });
}

// Which applications

const byUrl = [
  REPOSITORY,
  `${REPOSITORY}.git`,
  `${REPOSITORY}/`,
  `${REPOSITORY}-2`,
  'git@git.example.com:team/guestbook.git',
  'ssh://git@git.example.com:7999/team/guestbook',
  'ssh://git@ssh.git.example.com:443/Team/Guestbook',
  'https://user@git.example.com/team/guestbook',
  'https://user:password@git.example.com/team/guestbook',
  'https://other.example.com/team/guestbook',
  'git.example.com/team/guestbook',
].map((repoURL, index) => application(`app-${index}`, { source: { repoURL, path: '.' } }));
add('URLs', send.gitHubPush(), { applications: byUrl });
add('URLs of Bitbucket Server', send.bitbucketServerPush(), { applications: byUrl });
for (const url of [
  '',
  '%%',
  'https://git.example.com/team/guest%20book',
  'https://git.example.com:8443/team/guestbook',
])
  add(`URL "${url}"`, send.gitHubPush({ url }), {
    applications: [
      ...byUrl,
      application('escaped', { source: { repoURL: 'https://git.example.com/team/guest%20book' } }),
    ],
  });
const elsewhere = ['argocd', 'kube-system', 'end-to-end-tests', 'app-team-two', 'regex-1'].map((namespace) =>
  application(`in-${namespace}`, undefined, { namespace }),
);
for (const appNamespaces of [[], ['end-to-end-tests', 'app-team-*'], ['/^regex-[0-9]$/'], ['*']])
  add(`namespaces ${appNamespaces}`, send.gitHubPush(), { applications: elsewhere, appNamespaces });
add('namespaces, registry', send.gitHubPackage(), {
  applications: elsewhere.map((app) => ({
    ...app,
    spec: { ...app.spec, source: { repoURL: 'oci://ghcr.io/team/guestbook', targetRevision: '1.*' } },
  })),
  appNamespaces: ['app-team-*'],
});
const byImage: [string, string | undefined, string][] = [
  ['oci://ghcr.io/team/guestbook', undefined, '1.2.0'],
  ['oci://GHCR.io/Team/Guestbook/', undefined, '1.2.0'],
  ['ghcr.io/team/guestbook', undefined, '1.x'],
  ['ghcr.io/team', 'guestbook', '^1.0.0'],
  ['ghcr.io/team/', 'guestbook', '1.2.0'],
  ['ghcr.io/team', 'other', '1.2.0'],
  ['oci://ghcr.io/team/guestbook', undefined, '1.3.0'],
  ['oci://ghcr.io/team/guestbook', undefined, ''],
  ['oci://ghcr.io/team/guestbook', undefined, '*'],
  ['oci://registry.example.com/team/guestbook', undefined, '1.2.0'],
  ['oci://registry.example.com:8443/team/guestbook', undefined, '1.2.0'],
  ['oci://docker.io/team/guestbook', undefined, '1.2.0'],
  ['oci://docker.io/library/nginx', undefined, '*'],
];
const images = byImage.map(([repoURL, chart, targetRevision], index) =>
  application(`app-${index}`, { source: { repoURL, targetRevision, ...(chart !== undefined && { chart }) } }),
);
const registry = { applications: images, secrets: registries };
add('GHCR: images', send.gitHubPackage(), registry);
add('GHCR: other action', send.gitHubPackage({ action: 'updated' }), registry);
add('GHCR: type in capitals', send.gitHubPackage({}, { package_type: 'CONTAINER' }), registry);
add('GHCR: other type', send.gitHubPackage({}, { package_type: 'npm' }), registry);
add('GHCR: no tag', send.gitHubPackage({}, { package_version: {} }), registry);
add('GHCR: no version', send.gitHubPackage({}, { package_version: null }), registry);
add('Harbor: images', send.harborPush(), registry);
add('Harbor: other event', send.harborPush(undefined, undefined, 'PULL_ARTIFACT'), registry);
const digestOnly = { digest: 'sha256:a', resource_url: 'registry.example.com/team/guestbook@sha256:a' };
const tagged = (resource_url: string): object => ({ tag: '1.2.0', resource_url });
for (const resources of [
  [digestOnly],
  [digestOnly, tagged('registry.example.com:8443/team/guestbook:1.2.0')],
  [tagged('')],
  [tagged('registry.example.com')],
  [tagged('registry.example.com/')],
  [tagged('https://registry.example.com/team/guestbook:1.2.0')],
  [tagged(':%%'), tagged('registry.example.com/team/guestbook@sha256:a')],
  [],
  null,
  'x',
])
  add(`Harbor: resources ${JSON.stringify(resources)}`, send.harborPush(resources), registry);
for (const repository of [{ name: 'guestbook', namespace: 'team' }, { name: 'guestbook' }, {}, null])
  add(`Harbor: repository ${JSON.stringify(repository)}`, send.harborPush(undefined, repository), registry);
for (const repository of [
  { repo_name: 'team/guestbook' },
  { name: 'guestbook', namespace: 'team' },
  { name: 'nginx' },
  { repo_name: 'nginx' },
  { namespace: 'team' },
  {},
  null,
])
  add(`Docker Hub: ${JSON.stringify(repository)}`, send.dockerHubPush(repository), registry);
add('Docker Hub: no tag', send.dockerHubPush(undefined, ''), registry);
add('Docker Hub: wrong tag', send.dockerHubPush(undefined, 1), registry);

// Changed files

const drySource = { repoURL: REPOSITORY, targetRevision: 'HEAD', path: 'dry/path' };
const hydrated = (rest: object = {}): Partial<ApplicationSpec> => ({
  sourceHydrator: {
    drySource: { ...drySource, ...rest },
    syncSource: { targetBranch: 'main', path: 'sync/path' },
  },
});
const single: Partial<ApplicationSpec> = { source: source({ path: 'source/path', targetRevision: 'HEAD' }) };
const several: Partial<ApplicationSpec> = {
  sources: [source({ path: 'charts' }), source({ path: 'manifests' })],
};
const withFiles: [string, Partial<ApplicationSpec>, string | undefined, string[]][] = [
  ['single', single, undefined, ['source/path/app.yaml']],
  ['single, relative path', single, 'deploy', ['source/path/deploy/app.yaml']],
  ['single, other file', single, 'manifests', ['source/path/other/app.yaml']],
  ['single, several paths', single, 'manifests;dev/deploy;other/path', ['source/path/dev/deploy/app.yaml']],
  ['single, absolute path', single, '/shared;.', ['x', 'y', 'shared/a.yaml']],
  ['single, pattern', single, '/shared/*.yaml', ['x', 'shared/a.yaml']],
  ['single, no files', single, 'deploy', []],
  ['several', several, undefined, ['manifests/app.yaml']],
  ['several, relative path', several, 'components', ['manifests/components/app.yaml']],
  ['several, other file', several, 'components', ['x']],
  ['hydrated, sync path', hydrated(), undefined, ['sync/path/app.yaml']],
  ['hydrated, dry path', hydrated(), undefined, ['other/path/app.yaml']],
  ['hydrated, sync path with annotation', hydrated(), 'deploy', ['sync/path/deploy/app.yaml']],
  ['hydrated, dry path with annotation', hydrated(), 'deploy', ['dry/path/deploy/app.yaml']],
  ['hydrated, other file', hydrated(), 'deploy', ['dry/path/other/app.yaml']],
  ['hydrated, other branch', hydrated({ targetRevision: 'dev' }), 'deploy', ['dry/path/deploy/app.yaml']],
  ['hydrated, same branch', hydrated({ targetRevision: 'main' }), 'deploy', ['dry/path/deploy/app.yaml']],
];
for (const [name, spec, paths, files] of withFiles)
  for (const cachedSources of [[], [0], [1], [0, 1]]) {
    if (cachedSources.includes(1) && !spec.sources && !spec.sourceHydrator) continue;
    const app = application('guestbook', spec, paths === undefined ? {} : { paths });
    const cached = cachedSources.map((index) => ({
      application: 'guestbook',
      source: index,
      revision: BEFORE,
    }));
    add(`${name}, cached ${cachedSources}`, send.gitHubPush({ files }), { applications: [app], cached });
  }

const cached = [{ application: 'guestbook', source: 0, revision: BEFORE }];
const unaffected = (spec: Partial<ApplicationSpec>): Partial<WebhookCase> => ({
  applications: [application('guestbook', { ...single, ...spec }, { paths: 'deploy' })],
  cached,
});
add('cache: project', send.gitHubPush(), {
  ...unaffected({ project: 'default' }),
  projects: [project('default')],
});
add('cache: missing project', send.gitHubPush(), unaffected({ project: 'default' }));
add('cache: integrity', send.gitHubPush(), {
  ...unaffected({ project: 'default' }),
  projects: [
    project('default', {
      sourceIntegrity: {
        git: { policies: [{ repos: [{ url: '*' }], gpg: { mode: 'strict', keys: ['4AEE18F83AFDEB23'] } }] },
      },
    }),
  ],
});
add('cache: reference', send.gitHubPush(), {
  applications: [
    application(
      'guestbook',
      {
        sources: [
          source({ path: 'source/path', helm: { valueFiles: ['$ref/a.yaml'] } }),
          source({ ref: 'ref' }),
        ],
      },
      { paths: 'deploy' },
    ),
  ],
  cached,
});
for (const webhookManifestCacheWarmDisabled of [true, false])
  add(`cache: disabled for the repository ${webhookManifestCacheWarmDisabled}`, send.gitHubPush(), {
    ...unaffected({}),
    repositories: [{ repo: `${REPOSITORY}.git`, webhookManifestCacheWarmDisabled }],
  });
add(
  'cache: no commits',
  send.withBody(send.gitHubPush(), JSON.stringify({ ...send.gitHubPayload({}), before: '' })),
  unaffected({}),
);
add('cache: too many applications to refresh at once', send.gitHubPush(), {
  applications: Array.from({ length: 25 }, (_, index) => application(`app-${index}`)),
});

// Bitbucket has to be asked

const CLOUD = 'https://api.bitbucket.org/2.0/repositories/team/guestbook';
const cloudUrl = 'https://bitbucket.org/team/guestbook';
const changedInCloud = (path: string) => ({
  [`${CLOUD}/diffstat/${BEFORE}..${AFTER}`]: {
    status: 200,
    body: { page: 1, values: [{ status: 'modified', new: { path } }] },
  },
});
const cloudBranch = { [CLOUD]: { status: 200, body: { mainbranch: { type: 'branch', name: 'main' } } } };
const cloudApps = [
  application('deploy', { source: { repoURL: cloudUrl, path: 'deploy' } }, { paths: '.' }),
  application('other', { source: { repoURL: cloudUrl, path: 'other' } }, { paths: '.' }),
  application(
    'other-branch',
    { source: { repoURL: cloudUrl, path: 'deploy', targetRevision: 'dev' } },
    { paths: '.' },
  ),
];
const cloudCredentials: Record<string, Omit<Repository, 'repo'>> = {
  basic: { username: 'user', password: 'pass' },
  'access token': { username: 'x-token-auth', password: 'pass' },
  bearer: { bearerToken: 'token' },
  none: {},
};
for (const [name, credentials] of Object.entries(cloudCredentials))
  add(`Bitbucket API: ${name}`, send.bitbucketPush({ url: cloudUrl }), {
    applications: cloudApps,
    secrets,
    repositories: [{ repo: 'https://git.example.com/x' }, { ...credentials, repo: `${cloudUrl}.git` }],
    http: { ...changedInCloud('deploy/app.yaml'), ...cloudBranch },
  });
const cloud = { applications: cloudApps, secrets };
const cloudAnswers = { ...changedInCloud('deploy/app.yaml'), ...cloudBranch };
add('Bitbucket API: public repository', send.bitbucketPush({ url: cloudUrl }), {
  ...cloud,
  http: cloudAnswers,
});
add('Bitbucket API: other branch', send.bitbucketPush({ url: cloudUrl, ref: 'dev' }), {
  ...cloud,
  http: cloudAnswers,
});
add('Bitbucket API: no answers', send.bitbucketPush({ url: cloudUrl }), cloud);
add('Bitbucket API: no files', send.bitbucketPush({ url: cloudUrl }), { ...cloud, http: cloudBranch });
add('Bitbucket API: no branch', send.bitbucketPush({ url: cloudUrl, ref: 'dev' }), {
  ...cloud,
  http: changedInCloud('x'),
});
add('Bitbucket API: without a secret', send.bitbucketPush({ url: cloudUrl }), {
  applications: cloudApps,
  http: cloudAnswers,
});
add(
  'Bitbucket API: address of somebody else',
  send.bitbucketPush(
    { url: cloudUrl },
    { links: { self: { href: 'https://attacker.example/2.0' }, html: { href: cloudUrl } } },
  ),
  { ...cloud, http: cloudAnswers },
);
for (const full_name of ['', 'team', '/guestbook', 'team/'])
  add(`Bitbucket API: name "${full_name}"`, send.bitbucketPush({ url: cloudUrl }, { full_name }), {
    ...cloud,
    http: cloudAnswers,
  });

const SERVER = 'https://bitbucket.example.com';
const serverApi = `${SERVER}/rest/api/1.0/projects/TEAM/repos`;
const serverClone = (slug: string): object[] => [
  { name: 'http', href: `${SERVER}/scm/team/${slug}.git` },
  { name: 'ssh', href: `ssh://git@bitbucket.example.com:7999/team/${slug}.git` },
];
const page = (path: string, rest: object) => ({
  status: 200,
  body: { values: [{ path: { toString: path } }, {}, null], ...rest },
});
const serverBranch = { status: 200, body: { id: 'refs/heads/main', displayId: 'main', isDefault: true } };
const serverHttp = {
  [`${serverApi}/guestbook/changes`]: page('deploy/app.yaml', { isLastPage: true }),
  [`${serverApi}/guestbook/branches/default`]: serverBranch,
  [`${serverApi}/paged/changes#0`]: page('x', { isLastPage: false, nextPageStart: 1 }),
  [`${serverApi}/paged/changes#1`]: page('deploy/app.yaml', { isLastPage: true }),
  [`${serverApi}/paged/branches/default`]: serverBranch,
  [`${serverApi}/refused/changes`]: { status: 401, body: {} },
  [`${serverApi}/refused/branches/default`]: { status: 401, body: {} },
};
const serverApps = (slug: string): Application[] =>
  ['deploy', 'other'].flatMap((path) => [
    application(path, { source: { repoURL: `${SERVER}/scm/team/${slug}.git`, path } }, { paths: '.' }),
    application(
      `${path}-dev`,
      {
        source: {
          repoURL: `ssh://git@bitbucket.example.com:7999/team/${slug}.git`,
          path,
          targetRevision: 'dev',
        },
      },
      { paths: '.' },
    ),
  ]);
for (const slug of ['guestbook', 'paged', 'refused'])
  for (const branch of ['main', 'dev'])
    for (const name of [...Object.keys(cloudCredentials), 'unknown']) {
      const credentials = cloudCredentials[name];
      const request = send.bitbucketServerPush({ ref: `refs/heads/${branch}` }, serverClone(slug), slug);
      const repository = credentials && { repo: `${SERVER}/scm/team/${slug}`, ...credentials };
      add(
        `Bitbucket Server API: ${slug} ${branch} ${name}`,
        send.signed(request, 'X-Hub-Signature', SECRET, 'sha256='),
        {
          applications: serverApps(slug),
          secrets,
          http: serverHttp,
          repositories: repository ? [repository] : [],
        },
      );
    }

export { cases };
