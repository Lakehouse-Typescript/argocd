/**
 * The SCM provider generator, compared with the original: both talk to a server with the same answers, and send the
 * same requests. The cases are those of the tests of the original and more; the answers have only the fields that count.
 */
import type { Route } from './mock-server.ts';
import {
  API,
  everyField,
  FEWER_REQUESTS,
  filterCases,
  json,
  linked,
  prefixed,
  type Setup,
  scm,
  sha,
  TOKEN_REF,
} from './providers.ts';
import { compareScenarios, configMap, secret } from './scenarios.ts';
import type { WorldInput } from './world.ts';

// -----------------------------------------------------------------------------------------------------------------
// GitHub

const hubRepo = (id: number, name: string, rest: object = {}): object => ({
  id,
  name,
  owner: { login: 'example' },
  default_branch: 'main',
  ssh_url: `git@github.example.com:example/${name}.git`,
  clone_url: `https://github.example.com/example/${name}.git`,
  archived: false,
  topics: [],
  ...rest,
});
const hubBranch = (name: string, char: string): object => ({ name, commit: { sha: sha(char) } });
const HUB = '/api/v3/repos/example';
const HUB_ROUTES = [
  json('/api/v3/orgs/example/repos', [
    hubRepo(1, 'guestbook', { topics: ['web', 'demo'] }),
    hubRepo(2, 'other', { archived: true }),
    hubRepo(3, 'empty'),
  ]),
  json(`${HUB}/guestbook/branches`, [hubBranch('main', 'a'), hubBranch('dev/New_Things', 'b')]),
  json(`${HUB}/other/branches`, [hubBranch('main', 'c')]),
  json(`${HUB}/empty/branches`, []),
  json(`${HUB}/guestbook/branches/main`, hubBranch('main', 'a')),
  json(`${HUB}/other/branches/main`, hubBranch('main', 'c')),
  json(`${HUB}/guestbook/contents/deploy?ref=main`, { type: 'file' }),
  json(`${HUB}/guestbook/contents/deploy/app.yaml?ref=main`, { type: 'file' }),
  json(`${HUB}/other/contents/deploy?ref=main`, [{ type: 'file' }]),
];
const hub = (rest: object = {}): object => ({ github: { api: API, organization: 'example', ...rest } });
compareScenarios('scm-github', {
  'default branches': scm(hub(), HUB_ROUTES),
  'all branches': scm(hub({ allBranches: true }), HUB_ROUTES),
  'with a token': scm(hub({ tokenRef: TOKEN_REF }), HUB_ROUTES),
  'with a token of the environment': scm(hub(), HUB_ROUTES, { world: { env: { GITHUB_TOKEN: 'from-env' } } }),
  'without archived repositories': scm(hub({ excludeArchivedRepos: true }), HUB_ROUTES),
  'with HTTPS': scm(hub(), HUB_ROUTES, { generator: { cloneProtocol: 'https' } }),
  'with SSH': scm(hub(), HUB_ROUTES, { generator: { cloneProtocol: 'ssh' } }),
  'with another protocol': scm(hub(), HUB_ROUTES, { generator: { cloneProtocol: 'ftp' } }),
  'with values': scm(hub(), HUB_ROUTES, {
    generator: { values: { a: '{{repository}}-{{short_sha}}', b: '{{x}}' } },
  }),
  'with Go templates': scm(hub(), HUB_ROUTES, {
    set: everyField,
    generator: { values: { a: '{{ .url }}' } },
  }),
  'with a value that fails': scm(hub(), HUB_ROUTES, {
    set: everyField,
    generator: { values: { a: '{{ fail "no" }}' } },
  }),
  ...prefixed('filters', filterCases(hub, HUB_ROUTES)),
  'filters by path on default branches': scm(hub(), HUB_ROUTES, {
    generator: { filters: [{ pathsExist: ['deploy'] }] },
  }),
  'filters by a path that leaves the repository': scm(hub(), HUB_ROUTES, {
    generator: { filters: [{ pathsExist: ['../other'] }] },
  }),
  'several pages': scm(hub({ allBranches: true }), [
    ...linked(
      '/api/v3/orgs/example/repos',
      [[hubRepo(1, 'a')], [hubRepo(2, 'b')], [hubRepo(3, 'c')]],
      (page) => `page=${page}&per_page=100`,
    ),
    json(`${HUB}/a/branches`, [hubBranch('main', 'a')]),
    ...linked(
      `${HUB}/b/branches`,
      [[hubBranch('x', 'a')], [hubBranch('y', 'b')]],
      (page) => `page=${page}&per_page=100`,
    ),
    json(`${HUB}/c/branches`, [hubBranch('main', 'c')]),
  ]),
  'an unknown organization': scm(hub(), []),
  'an unknown organization with details': scm(hub(), [
    json(
      '/api/v3/orgs/example/repos',
      {
        message: 'Validation Failed',
        errors: [{ resource: 'Org', field: 'name', code: 'invalid', message: 'x' }, 'text'],
      },
      { status: 422 },
    ),
  ]),
  'no access': scm(hub(), [
    json('/api/v3/orgs/example/repos', { message: 'Bad credentials' }, { status: 401 }),
  ]),
  'too many requests': scm(hub(), [
    json(
      '/api/v3/orgs/example/repos',
      { message: 'slow down', documentation_url: 'https://docs.github.com/rest#secondary-rate-limits' },
      { status: 403 },
    ),
  ]),
  'an answer without JSON': scm(hub(), [{ path: '/api/v3/orgs/example/repos', status: 500, body: 'oops' }]),
  'a job on the side of the server': scm(hub(), [json('/api/v3/orgs/example/repos', {}, { status: 202 })]),
  'branches that fail': scm(hub({ allBranches: true }), [
    ...HUB_ROUTES.slice(0, 1),
    json(`${HUB}/guestbook/branches`, { message: 'no' }, { status: 500 }),
  ]),
  'a default branch that fails': scm(hub(), [
    ...HUB_ROUTES.slice(0, 1),
    json(`${HUB}/guestbook/branches/main`, { message: 'no' }, { status: 500 }),
  ]),
  'a path that fails': scm(
    hub(),
    [...HUB_ROUTES.slice(0, 6), json(`${HUB}/guestbook/contents/deploy`, { message: 'no' }, { status: 500 })],
    { generator: { filters: [{ pathsExist: ['deploy'] }] } },
  ),
  'special characters': scm(hub({ organization: 'ex.ample' }), [
    json('/api/v3/orgs/ex.ample/repos', [
      hubRepo(1, 'guest', { owner: { login: 'ex.ample' }, default_branch: 'a/b#c' }),
    ]),
    json('/api/v3/repos/ex.ample/guest/branches/a%2Fb%23c', hubBranch('a/b#c', 'a')),
  ]),
  'no repositories': scm(hub(), [json('/api/v3/orgs/example/repos', [])]),
  'an API below a path': scm(hub({ api: `${API}/api/v3/` }), HUB_ROUTES),
  'an invalid URL': scm(hub({ api: 'http://[' }), HUB_ROUTES),
  'a missing secret': scm(hub({ tokenRef: { secretName: 'none', key: 'x' } }), HUB_ROUTES),
  'a missing key': scm(hub({ tokenRef: { secretName: 'token', key: 'x' } }), HUB_ROUTES),
  'a secret without the label in strict mode': scm(hub({ tokenRef: TOKEN_REF }), HUB_ROUTES, {
    world: { options: { tokenRefStrict: true } },
  }),
  'a secret with the label in strict mode': scm(
    hub({ tokenRef: { secretName: 'creds', key: 'token' } }),
    HUB_ROUTES,
    {
      world: { options: { tokenRefStrict: true } },
      objects: [
        secret(
          'creds',
          { token: 'strict-token' },
          { labels: { 'argocd.argoproj.io/secret-type': 'scm-creds' } },
        ),
      ],
    },
  ),
  'a missing app': scm(hub({ appSecretName: 'none' }), HUB_ROUTES),
  'a secret without an app': scm(hub({ appSecretName: 'token' }), HUB_ROUTES),
  'SCM providers are disabled': scm(hub(), HUB_ROUTES, { world: { options: { disableScmProviders: true } } }),
  'a server that is not allowed': scm(hub(), HUB_ROUTES, {
    world: { options: { allowedScmProviders: ['https://one.example.com', 'https://two.example.com'] } },
  }),
  'a server that is allowed': scm(hub(), HUB_ROUTES, {
    world: { options: { allowedScmProviders: ['https://one.example.com', API] } },
  }),
  'no provider': scm({}, []),
});

// -----------------------------------------------------------------------------------------------------------------
// GitLab

const project = (id: number, path: string, rest: object = {}): object => ({
  id,
  path,
  name: `Name of ${path}`,
  namespace: { full_path: 'example/team' },
  default_branch: 'main',
  ssh_url_to_repo: `git@gitlab.example.com:example/team/${path}.git`,
  http_url_to_repo: `https://gitlab.example.com/example/team/${path}.git`,
  topics: [],
  ...rest,
});
const labBranch = (name: string, char: string): object => ({ name, commit: { id: sha(char) } });
const LAB = '/api/v4/projects';
const GROUP = '/api/v4/groups/example/projects';
const LAB_ROUTES = [
  json(GROUP, [
    project(1, 'guestbook', { topics: ['web', 'demo'], tag_list: ['old'] }),
    project(2, 'other', { tag_list: ['old', 'web'] }),
    project(3, 'empty', { default_branch: null }),
  ]),
  json(`${LAB}/1/repository/branches`, [labBranch('main', 'a'), labBranch('dev/x', 'b')]),
  json(`${LAB}/2/repository/branches`, [labBranch('main', 'c')]),
  json(`${LAB}/1/repository/branches/main`, labBranch('main', 'a')),
  json(`${LAB}/2/repository/branches/main`, labBranch('main', 'c')),
  json(`${LAB}/3/repository/branches/`, { message: '404 Branch Not Found' }, { status: 404 }),
  json(`${LAB}/example%2Fteam%2Fguestbook`, project(1, 'guestbook')),
  json(`${LAB}/example%2Fteam%2Fother`, project(2, 'other')),
  json(`${LAB}/1/repository/tree?path=deploy&ref=main`, [{ name: 'x' }]),
  json(`${LAB}/1/repository/files/deploy%2Fapp%2Eyaml?ref=main`, { file_name: 'app.yaml' }),
];
const lab = (rest: object = {}): object => ({ gitlab: { api: API, group: 'example', ...rest } });

compareScenarios('scm-gitlab', {
  'default branches': scm(lab(), LAB_ROUTES),
  'all branches': scm(lab({ allBranches: true }), LAB_ROUTES),
  'with a token': scm(lab({ tokenRef: TOKEN_REF }), LAB_ROUTES),
  'with a token of the environment': scm(lab(), LAB_ROUTES, { world: { env: { GITLAB_TOKEN: 'from-env' } } }),
  'with HTTPS': scm(lab(), LAB_ROUTES, { generator: { cloneProtocol: 'https' } }),
  'with another protocol': scm(lab(), LAB_ROUTES, { generator: { cloneProtocol: 'ftp' } }),
  'with Go templates': scm(lab(), LAB_ROUTES, { set: everyField }),
  'with subgroups': scm(lab({ includeSubgroups: true, topic: 'web' }), LAB_ROUTES),
  'without shared projects': scm(lab({ includeSharedProjects: false }), LAB_ROUTES),
  'with shared projects': scm(lab({ includeSharedProjects: true, includeArchivedRepos: true }), LAB_ROUTES),
  'without archived projects': scm(lab({ includeArchivedRepos: false }), LAB_ROUTES),
  ...prefixed('filters', filterCases(lab, LAB_ROUTES)),
  'a subgroup': scm(lab({ group: 'example/team.one' }), [
    json('/api/v4/groups/example%2Fteam%2Eone/projects', [project(1, 'guestbook')]),
    json(`${LAB}/1/repository/branches/main`, labBranch('main', 'a')),
  ]),
  'an API below a path': scm(lab({ api: `${API}/api/v4/` }), LAB_ROUTES),
  'an unknown group': scm(lab(), []),
  'no access': scm(lab(), [json(GROUP, { message: '401 Unauthorized' }, { status: 401 })]),
  'an error with details': scm(lab(), [
    json(GROUP, { message: { name: ['is bad', 'is long'], b: true }, error: 'x', n: 1 }, { status: 400 }),
  ]),
  'an error without JSON': scm(lab(), [{ path: GROUP, status: 400, body: '<html>' }]),
  'branches that fail': scm(lab({ allBranches: true }), [
    ...LAB_ROUTES.slice(0, 1),
    json(`${LAB}/1/repository/branches`, { message: 'no' }, { status: 403 }),
  ]),
  'a default branch that fails': scm(lab(), [
    ...LAB_ROUTES.slice(0, 1),
    json(`${LAB}/1/repository/branches/main`, { message: 'no' }, { status: 403 }),
  ]),
  'a project that cannot be read for its paths': scm(lab(), LAB_ROUTES.slice(0, 6), {
    generator: { filters: [{ pathsExist: ['deploy'] }] },
  }),
  'a path that fails': scm(
    lab(),
    [...LAB_ROUTES.slice(0, 8), json(`${LAB}/1/repository/tree`, { message: 'no' }, { status: 403 })],
    { generator: { filters: [{ pathsExist: ['deploy'] }] } },
  ),
  'no projects': scm(lab(), [json(GROUP, [])]),
  'a certificate that is missing': scm(lab({ caRef: { configMapName: 'none', key: 'ca' } }), LAB_ROUTES),
  'a certificate without the key': scm(lab({ caRef: { configMapName: 'ca', key: 'none' } }), LAB_ROUTES, {
    objects: [configMap('ca', { ca: 'x' })],
  }),
  'a certificate that is none': scm(lab({ caRef: { configMapName: 'ca', key: 'ca' } }), LAB_ROUTES, {
    objects: [configMap('ca', { ca: 'x' })],
  }),
  'several pages': scm(lab({ allBranches: true }), [
    json(`${GROUP}?include_subgroups=false&page=2&per_page=100&topic=&with_shared=true`, [project(2, 'b')], {
      headers: { 'X-Page': '2', 'X-Total-Pages': '2' },
    }),
    json(GROUP, [project(1, 'a')], { headers: { 'X-Page': '1', 'X-Next-Page': '2', 'X-Total-Pages': '2' } }),
    json(`${LAB}/1/repository/branches`, [labBranch('x', 'a')], {
      headers: { 'X-Page': '1', 'X-Next-Page': '2' },
    }),
    json(`${LAB}/1/repository/branches?page=2&per_page=100`, [labBranch('y', 'b')], {
      headers: { 'X-Page': '2' },
    }),
    json(`${LAB}/2/repository/branches`, [labBranch('z', 'c')]),
  ]),
});

// -----------------------------------------------------------------------------------------------------------------
// Gitea

const teaRepo = (id: number, name: string, rest: object = {}): object => ({
  id,
  name,
  owner: { login: 'example' },
  default_branch: 'main',
  ssh_url: `git@gitea.example.com:example/${name}.git`,
  html_url: `https://gitea.example.com/example/${name}`,
  clone_url: `https://gitea.example.com/example/${name}.git`,
  archived: false,
  ...rest,
});
const TEA = '/api/v1/repos/example';
const TEA_ROUTES = [
  json('/api/v1/version', { version: '1.17.0' }),
  json('/api/v1/orgs/example/repos', [teaRepo(1, 'guestbook'), teaRepo(2, 'other', { archived: true })]),
  json(`${TEA}/guestbook/labels`, [{ name: 'web' }, { name: 'demo' }]),
  json(`${TEA}/other/labels`, []),
  json(`${TEA}/guestbook/branches`, [labBranch('main', 'a'), labBranch('dev/x', 'b')]),
  json(`${TEA}/other/branches`, [labBranch('main', 'c')]),
  json(`${TEA}/guestbook/branches/main`, labBranch('main', 'a')),
  json(`${TEA}/other/branches/main`, labBranch('main', 'c')),
  json(`${TEA}/guestbook/contents/deploy?ref=main`, [{ name: 'app.yaml' }]),
  json(`${TEA}/guestbook/contents/deploy/app.yaml?ref=main`, { name: 'app.yaml' }),
];
const tea = (rest: object = {}): object => ({ gitea: { api: API, owner: 'example', ...rest } });

compareScenarios(
  'scm-gitea',
  {
    'default branches': scm(tea(), TEA_ROUTES),
    'all branches': scm(tea({ allBranches: true }), TEA_ROUTES),
    'with a token': scm(tea({ tokenRef: TOKEN_REF }), TEA_ROUTES),
    'with a token of the environment': scm(tea(), TEA_ROUTES, {
      world: { env: { GITEA_TOKEN: 'from-env' } },
    }),
    'an insecure server': scm(tea({ insecure: true }), TEA_ROUTES),
    'with HTTPS': scm(tea(), TEA_ROUTES, { generator: { cloneProtocol: 'https' } }),
    'with another protocol': scm(tea(), TEA_ROUTES, { generator: { cloneProtocol: 'ftp' } }),
    'with Go templates': scm(tea(), TEA_ROUTES, { set: everyField }),
    'without archived repositories': scm(tea({ excludeArchivedRepos: true }), TEA_ROUTES),
    ...prefixed('filters', filterCases(tea, TEA_ROUTES)),
    'an unknown organization': scm(tea(), TEA_ROUTES.slice(0, 1)),
    'no access': scm(tea(), [
      ...TEA_ROUTES.slice(0, 1),
      json('/api/v1/orgs/example/repos', { message: 'no' }, { status: 403 }),
    ]),
    'a missing default branch': scm(tea(), TEA_ROUTES.slice(0, 4)),
    'a default branch that fails': scm(tea(), [
      ...TEA_ROUTES.slice(0, 4),
      json(`${TEA}/guestbook/branches/main`, { message: 'no' }, { status: 500 }),
    ]),
    'labels that fail': scm(tea(), TEA_ROUTES.slice(0, 2)),
    'an error without a message': scm(tea(), [
      ...TEA_ROUTES.slice(0, 1),
      json('/api/v1/orgs/example/repos', { x: 1 }, { status: 500 }),
    ]),
    'an error without JSON': scm(tea(), [
      ...TEA_ROUTES.slice(0, 1),
      { path: '/api/v1/orgs/example/repos', status: 502, body: '<html>' },
    ]),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// Bitbucket Server

const serverRepo = (id: number, name: string): object => ({
  id,
  name,
  slug: name,
  project: { key: 'EX' },
  links: {
    clone: [
      { name: 'http', href: `https://bitbucket.example.com/scm/ex/${name}.git` },
      { name: 'ssh', href: `ssh://git@bitbucket.example.com/ex/${name}.git` },
    ],
  },
});
const serverBranch = (displayId: string, char: string): object => ({
  id: `refs/heads/${displayId}`,
  displayId,
  latestCommit: sha(char),
});
const page = (values: unknown[], nextPageStart?: number): object => ({
  values,
  isLastPage: nextPageStart === undefined,
  ...(nextPageStart !== undefined && { nextPageStart }),
});
const EX = '/rest/api/1.0/projects/EX/repos';
const SERVER_ROUTES = [
  json(EX, page([serverRepo(1, 'guestbook'), serverRepo(2, 'other'), serverRepo(3, 'empty')])),
  json(`${EX}/guestbook/branches/default`, serverBranch('main', 'a')),
  json(`${EX}/other/branches/default`, serverBranch('main', 'c')),
  json(`${EX}/empty/branches/default`, { errors: [{ message: 'no' }] }, { status: 404 }),
  json(`${EX}/guestbook/branches`, page([serverBranch('main', 'a'), serverBranch('dev/x', 'b')])),
  json(`${EX}/other/branches`, page([serverBranch('main', 'c')])),
  json(`${EX}/guestbook/browse/deploy?at=main&limit=100&type=true`, { type: 'DIRECTORY' }),
  json(`${EX}/guestbook/browse/deploy/app.yaml?at=main&limit=100&type=true`, { type: 'FILE' }),
];
const server = (rest: object = {}): object => ({ bitbucketServer: { api: API, project: 'EX', ...rest } });
const BASIC = { basicAuth: { username: 'admin', passwordRef: TOKEN_REF } };

compareScenarios(
  'scm-bitbucket-server',
  {
    'default branches': scm(server(), SERVER_ROUTES),
    'all branches': scm(server({ allBranches: true }), SERVER_ROUTES),
    'with a password': scm(server(BASIC), SERVER_ROUTES),
    'with a token': scm(server({ bearerToken: { tokenRef: TOKEN_REF } }), SERVER_ROUTES),
    'with a missing password': scm(
      server({ basicAuth: { username: 'admin', passwordRef: { secretName: 'none', key: 'x' } } }),
      SERVER_ROUTES,
    ),
    'with HTTPS': scm(server(), SERVER_ROUTES, { generator: { cloneProtocol: 'https' } }),
    'with SSH': scm(server(), SERVER_ROUTES, { generator: { cloneProtocol: 'ssh' } }),
    'with another protocol': scm(server(), SERVER_ROUTES, { generator: { cloneProtocol: 'http' } }),
    'with Go templates': scm(server(), SERVER_ROUTES, { set: everyField }),
    ...prefixed('filters', filterCases(server, SERVER_ROUTES)),
    'a URL that ends in /rest': scm(server({ api: `${API}/rest` }), SERVER_ROUTES),
    'a URL that ends in /rest/': scm(server({ api: `${API}/rest/` }), SERVER_ROUTES),
    'several pages': scm(server({ allBranches: true }), [
      json(EX, page([serverRepo(1, 'a')], 25)),
      json(`${EX}?limit=100&start=25`, page([serverRepo(2, 'b')])),
      json(`${EX}/a/branches/default`, serverBranch('main', 'a')),
      json(`${EX}/b/branches/default`, serverBranch('main', 'c')),
      json(`${EX}/a/branches`, page([serverBranch('main', 'a')], 7)),
      json(`${EX}/a/branches?limit=100&start=7`, page([serverBranch('dev', 'b')])),
      json(`${EX}/b/branches`, page([])),
    ]),
    'an unknown project': scm(server(), []),
    'no access': scm(server(), [json(EX, { errors: [{ message: 'no' }] }, { status: 401 })]),
    'a default branch that fails': scm(server(), [
      ...SERVER_ROUTES.slice(0, 1),
      json(`${EX}/guestbook/branches/default`, {}, { status: 500 }),
    ]),
    'a repository without a default branch': scm(server(), [
      json(EX, page([serverRepo(1, 'guestbook'), serverRepo(2, 'other')])),
      { path: `${EX}/guestbook/branches/default`, status: 204 },
      json(`${EX}/other/branches/default`, serverBranch('main', 'c')),
    ]),
    'branches that fail': scm(server({ allBranches: true }), [
      ...SERVER_ROUTES.slice(0, 3),
      json(`${EX}/guestbook/branches`, {}, { status: 500 }),
    ]),
    'a path that fails': scm(
      server(),
      [...SERVER_ROUTES.slice(0, 4), json(`${EX}/guestbook/browse/deploy`, {}, { status: 500 })],
      { generator: { filters: [{ pathsExist: ['deploy'] }] } },
    ),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// Bitbucket Cloud

const cloudRepo = (slug: string, rest: object = {}): object => ({
  uuid: `{0000-${slug}}`,
  slug,
  name: `Name of ${slug}`,
  owner: { nickname: 'example' },
  mainbranch: { name: 'main', type: 'branch' },
  links: {
    clone: [
      { name: 'https', href: `https://bitbucket.example.com/example/${slug}.git` },
      { name: 'ssh', href: `git@bitbucket.example.com:example/${slug}.git` },
    ],
  },
  ...rest,
});
const cloudBranch = (name: string, char: string): object => ({ name, target: { hash: sha(char) } });
const CLOUD = '/2.0/repositories/example';
const CLOUD_ROUTES = [
  json(CLOUD, { values: [cloudRepo('guestbook'), cloudRepo('other')] }),
  json(`${CLOUD}/guestbook/refs/branches`, { values: [cloudBranch('main', 'a'), cloudBranch('dev/x', 'b')] }),
  json(`${CLOUD}/other/refs/branches`, { values: [cloudBranch('main', 'c')] }),
  json(`${CLOUD}/guestbook/refs/branches/main`, cloudBranch('main', 'a')),
  json(`${CLOUD}/other/refs/branches/main`, cloudBranch('main', 'c')),
  json(`${CLOUD}/guestbook/src/${sha('a')}/deploy`, { type: 'commit_directory' }),
  json(`${CLOUD}/guestbook/src/${sha('a')}/deploy/app.yaml`, { type: 'commit_file' }),
];
const cloud = (rest: object = {}): object => ({
  bitbucket: { owner: 'example', user: 'admin', appPasswordRef: TOKEN_REF, ...rest },
});
const inCloud = (provider: object, routes: Route[], setup: Setup = {}): WorldInput =>
  scm(provider, routes, {
    ...setup,
    world: { env: { BITBUCKET_API_BASE_URL: '{{server}}/2.0' }, ...setup.world },
  });
const withCloud = (cases: Record<string, WorldInput>): Record<string, WorldInput> =>
  Object.fromEntries(
    Object.entries(cases).map(([name, input]) => [
      name,
      { ...input, env: { BITBUCKET_API_BASE_URL: '{{server}}/2.0' } },
    ]),
  );

compareScenarios(
  'scm-bitbucket-cloud',
  {
    'default branches': inCloud(cloud(), CLOUD_ROUTES),
    'all branches': inCloud(cloud({ allBranches: true }), CLOUD_ROUTES),
    'a missing password': inCloud(cloud({ appPasswordRef: { secretName: 'none', key: 'x' } }), CLOUD_ROUTES),
    'with HTTPS': inCloud(cloud(), CLOUD_ROUTES, { generator: { cloneProtocol: 'https' } }),
    'with SSH': inCloud(cloud(), CLOUD_ROUTES, { generator: { cloneProtocol: 'ssh' } }),
    'with another protocol': inCloud(cloud(), CLOUD_ROUTES, { generator: { cloneProtocol: 'http' } }),
    'with Go templates': inCloud(cloud(), CLOUD_ROUTES, { set: everyField }),
    ...prefixed('filters', withCloud(filterCases(cloud, CLOUD_ROUTES))),
    'several pages': inCloud(cloud(), [
      json(CLOUD, { values: [cloudRepo('guestbook')], next: `{{server}}${CLOUD}?role=member&page=2` }),
      json(`${CLOUD}?page=2&role=member`, { values: [cloudRepo('other')] }),
      json(`${CLOUD}?role=member&page=2`, { values: [cloudRepo('other')] }),
      ...CLOUD_ROUTES.slice(1),
    ]),
    'an unknown workspace': inCloud(cloud(), []),
    'an empty workspace name': inCloud(cloud({ owner: '' }), []),
    'no access': inCloud(cloud(), [json(CLOUD, { error: { message: 'no' } }, { status: 403 })]),
    'a missing default branch': inCloud(cloud(), CLOUD_ROUTES.slice(0, 1)),
    'an empty default branch': inCloud(cloud(), [
      json(CLOUD, { values: [cloudRepo('x', { mainbranch: { name: '' } })] }),
    ]),
    'a branch without a commit': inCloud(cloud(), [
      ...CLOUD_ROUTES.slice(0, 1),
      json(`${CLOUD}/guestbook/refs/branches/main`, { name: 'main', target: {} }),
    ]),
    'a path that fails': inCloud(
      cloud(),
      [...CLOUD_ROUTES.slice(0, 5), json(`${CLOUD}/guestbook/src/${sha('a')}/deploy`, {}, { status: 500 })],
      { generator: { filters: [{ pathsExist: ['deploy'] }] } },
    ),
    'links of another type': inCloud(cloud(), [
      json(CLOUD, { values: [cloudRepo('x', { links: { clone: 'x' } })] }),
    ]),
  },
  FEWER_REQUESTS,
);
