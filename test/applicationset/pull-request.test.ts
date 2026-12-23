/** The pull request generator with all providers, compared with the original. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import type { Route } from './mock-server.ts';
import {
  API,
  azureRoutes,
  FEWER_REQUESTS,
  json,
  linked,
  prefixed,
  sha,
  TOKEN,
  TOKEN_REF,
} from './providers.ts';
import { appSet, compareScenarios, generate, secret, template } from './scenarios.ts';
import type { WorldInput } from './world.ts';

interface Pull {
  number: number;
  title?: string;
  branch?: string;
  target?: string;
  head?: string;
  author?: string;
  labels?: string[];
}

/** Pull requests that all providers offer in their own form. */
const PULLS: Required<Pull>[] = [
  {
    number: 1,
    title: 'Add a guestbook',
    branch: 'feature/guest_book',
    target: 'main',
    head: sha('a'),
    author: 'alice',
    labels: ['preview', 'web'],
  },
  {
    number: 22,
    title: 'Fix: "quotes" & {{braces}}',
    branch: `fix/${'long-'.repeat(15)}name`,
    target: 'release-1.0',
    head: sha('b'),
    author: 'bob',
    labels: ['preview'],
  },
  { number: 333, title: '', branch: 'Ünïcode', target: 'main', head: 'abc', author: 'carol', labels: [] },
];

interface Provider {
  spec(rest?: object): object;
  pulls(pulls: readonly Required<Pull>[]): unknown;
  path: string;
  /** Requests that only the original sends. */
  extra?: Route[];
}

const setup = (
  provider: object,
  routes: Route[],
  { generator, set, objects }: { generator?: object; set?: object; objects?: KubernetesObject[] } = {},
): WorldInput =>
  generate(
    appSet({
      generators: [{ pullRequest: { ...provider, ...generator } }],
      template: template('guestbook-{{number}}', {
        source: {
          repoURL: 'https://git.example.com/guestbook',
          targetRevision: '{{head_sha}}',
          path: 'guestbook',
        },
        info: [{ name: 'title', value: '{{title}}' }],
      }),
      ...set,
    }),
    { routes, objects: [TOKEN, ...(objects ?? [])] },
  );

const GO_TEMPLATE = {
  goTemplate: true,
  template: template('guestbook-{{.number}}', {
    info: [
      { name: 'about', value: '{{ .branch_slug }} {{ .labels }} {{ .head_short_sha_7 }} {{ .author }}' },
    ],
  }),
};

/** What must be the same with every provider. */
function commonCases({ spec, pulls, path, extra = [] }: Provider): Record<string, WorldInput> {
  const routes = [...extra, json(path, pulls(PULLS))];
  const answer = (route: Partial<Route>): Route[] => [...extra, { path, ...route }];
  const filtered = (...filters: object[]): WorldInput => setup(spec(), routes, { generator: { filters } });
  const skip = { generator: { continueOnRepoNotFoundError: true } };
  return {
    'three pull requests': setup(spec(), routes),
    'with Go templates': setup(spec(), routes, { set: GO_TEMPLATE }),
    'without pull requests': setup(spec(), [...extra, json(path, pulls([]))]),
    'with values': setup(spec(), routes, {
      generator: { values: { name: '{{author}}-{{number}}', fixed: 'x' } },
    }),
    'with values in Go templates': setup(spec(), routes, {
      generator: { values: { name: '{{ .author }}-{{ index .labels 0 }}' } },
      set: { ...GO_TEMPLATE, goTemplateOptions: ['missingkey=error'] },
    }),
    'with a requeue interval': setup(spec(), routes, { generator: { requeueAfterSeconds: 60 } }),
    'by branch': filtered({ branchMatch: '^feature/' }),
    'by target branch': filtered({ targetBranchMatch: '^release' }),
    'by title': filtered({ titleMatch: '(?i)GUEST' }),
    'by title or branch': filtered({ titleMatch: '^$' }, { branchMatch: 'fix' }),
    'by title and branch': filtered({ titleMatch: 'Fix', branchMatch: 'feature' }),
    'by nothing': filtered({}),
    'by an invalid branch': filtered({ branchMatch: '(' }),
    'by an invalid target branch': filtered({ targetBranchMatch: '[a' }),
    'by an invalid title': filtered({ titleMatch: '*' }),
    'a missing repository': setup(spec(), answer({ status: 404, body: '{"message":"Not Found"}' })),
    'a missing repository to skip': setup(
      spec(),
      answer({ status: 404, body: '{"message":"Not Found"}' }),
      skip,
    ),
    'a refusal to skip': setup(spec(), answer({ status: 403, body: '{"message":"Forbidden"}' }), skip),
    'an answer that is not JSON': setup(spec(), answer({ body: '<html></html>' })),
    'an empty answer': setup(spec(), answer({ body: '' })),
    'an error without JSON': setup(spec(), answer({ status: 400, body: 'no' })),
    'a missing secret': setup(spec({ tokenRef: { secretName: 'none', key: 'token' } }), routes),
    'a missing key': setup(spec({ tokenRef: { secretName: 'token', key: 'none' } }), routes),
  };
}

const labelCases = ({ spec, pulls, path, extra = [] }: Provider): Record<string, WorldInput> => {
  const routes = [...extra, json(path, pulls(PULLS))];
  const labelled = (...labels: string[]): WorldInput => setup(spec({ labels }), routes);
  return {
    'with one label': labelled('preview'),
    'with two labels': labelled('web', 'preview'),
    'with a missing label': labelled('preview', 'none'),
    'with a label in another case': labelled('Preview'),
  };
};

// -----------------------------------------------------------------------------------------------------------------
// GitHub

const GITHUB_PULLS = '/api/v3/repos/example/guestbook/pulls';
const gitHub: Provider = {
  spec: (rest) => ({
    github: { api: API, owner: 'example', repo: 'guestbook', tokenRef: TOKEN_REF, ...rest },
  }),
  pulls: (pulls) =>
    pulls.map(({ number, title, branch, target, head, author, labels }) => ({
      number,
      title,
      head: { ref: branch, sha: head },
      base: { ref: target },
      user: { login: author },
      labels: labels.map((name) => ({ name })),
    })),
  path: GITHUB_PULLS,
};

/** A key that was made for this test; it opens nothing. */
const APP_KEY = `-----BEGIN RSA PRIVATE KEY-----
MIICXQIBAAKBgQC+Zk2IVQy/ivUh8ilndj1k3usmJ0UAaFC8dTDEvgmljZkGpNGC
QynPtbBMxFG38ai5P+yIuvS8wHDOvtQ5g1v8tIwtRkoT003kngnGAj75WMmuhMkH
U155h+Aa7y7eG7E5qRT6c4vuNgtbJNUmGCkAhg3/7vK0Y0cFgBvAU1YivQIDAQAB
AoGAYerq5LoYnEkyWAraEENWv5GFDVIUwmjjXIhIVGYHQATaNfh9Zqhz0EZ4LIKq
JBc71klxs7+yLYAqg6jQK+PKYf8nqbj6/D09Q1jRLvcBzIc+G4iBzcVKDG7dDVPo
aLgZLw4PeerRVcXR+3mTFDF47a7KhVOz74JU0n9adCdMIAECQQD4pe8RyE90ZH/2
oM55TFNNqw/sWmYQ3bd0sxjOZNG347jsuR+2f8uEhFDw3G8bo0yxv7OPHKhXprJ0
10g0QuO9AkEAxAd5cgZ/Vz51cIFlVagve//pls/OHFgni1s31iCKp3rPIKGNIAH7
v/3DckQUWLk8rDMqislxxyw6V4zAigSrAQJBAM0sLw9fWKDUZPrfSkCxCHQoWWVQ
WrREH6N+PVPhwWOZ1vgO8eonnYnlnNyDKHOH1js90i6fGRHqjYr4Ma5eG4kCQAUf
sOPzGYb9QfKT30My5zLViJSBkACbqUTyOG5nYVhpVFqk/lxU0PC+wEoPT3zWMqjJ
mZYRF+E93bSGIE47OwECQQDEGYtKilSyubiNsGHepYsTjo9h9oVfcqVAulae7LqE
/4B6QDyBVjXiJ+JNAZlMw/nFy/1sxX5HS22dfiLY9bY/
-----END RSA PRIVATE KEY-----
`;
const appSecret = (rest: Record<string, string> = {}): KubernetesObject =>
  secret('app', {
    githubAppID: '1',
    githubAppInstallationID: '2',
    githubAppPrivateKey: APP_KEY,
    ...rest,
  });
const tokenRoute = (path: string): Route =>
  json(
    path,
    { token: 'installation-token', expires_at: '2100-01-01T00:00:00Z' },
    { method: 'POST', status: 201 },
  );
const gitHubPulls = json(GITHUB_PULLS, gitHub.pulls(PULLS));
const withApp = (app: KubernetesObject, routes: Route[], rest: object = {}): WorldInput =>
  setup(gitHub.spec({ appSecretName: 'app', ...rest }), routes, { objects: [app] });

// The original asks for a new token each time.
compareScenarios(
  'pulls-github-app',
  {
    'a GitHub App': withApp(appSecret(), [tokenRoute('/app/installations/2/access_tokens'), gitHubPulls]),
    'a GitHub App of a server': withApp(
      appSecret({ githubAppEnterpriseBaseUrl: API }),
      [tokenRoute('/app/installations/2/access_tokens'), gitHubPulls],
      { api: null },
    ),
    'a GitHub App with an API path': withApp(
      appSecret(),
      [tokenRoute('/api/v3/app/installations/2/access_tokens'), gitHubPulls],
      { api: `${API}/api/v3/` },
    ),
    'a GitHub App without an installation': withApp(appSecret({ githubAppInstallationID: '0' }), [
      tokenRoute('/app/installations/7/access_tokens'),
      json('/api/v3/orgs/example/installation', { id: 7, account: { login: 'Example' } }),
      gitHubPulls,
    ]),
    'a GitHub App of a user': withApp(appSecret({ githubAppInstallationID: '0', githubAppID: '3' }), [
      tokenRoute('/app/installations/8/access_tokens'),
      json('/api/v3/users/example/installation', { id: 8, account: { login: 'Example' } }),
      gitHubPulls,
    ]),
  },
  FEWER_REQUESTS,
);

compareScenarios('pulls-github', {
  ...prefixed('all', commonCases(gitHub)),
  ...prefixed('labels', labelCases(gitHub)),
  'several pages': setup(
    gitHub.spec(),
    linked(
      GITHUB_PULLS,
      PULLS.map((pull) => gitHub.pulls([pull]) as unknown[]),
      (page) => `page=${page}&per_page=100`,
    ),
  ),
  'an error on the second page': setup(gitHub.spec(), [
    json(`${GITHUB_PULLS}?page=2&per_page=100`, { message: 'broken' }, { status: 500 }),
    json(GITHUB_PULLS, gitHub.pulls(PULLS), {
      headers: { Link: `<{{server}}${GITHUB_PULLS}?page=2>; rel="next"` },
    }),
  ]),
  'without a token': setup(gitHub.spec({ tokenRef: null }), [json(GITHUB_PULLS, gitHub.pulls(PULLS))]),
  'a rate limit': setup(gitHub.spec(), [
    json(
      GITHUB_PULLS,
      { message: 'API rate limit exceeded' },
      { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '4102444800' } },
    ),
  ]),
  'an incomplete GitHub App': setup(
    gitHub.spec({ appSecretName: 'app' }),
    [json(GITHUB_PULLS, gitHub.pulls(PULLS))],
    { objects: [secret('app', { githubAppID: '1' })] },
  ),
  'a missing GitHub App': setup(gitHub.spec({ appSecretName: 'none' }), []),
});

// -----------------------------------------------------------------------------------------------------------------
// GitLab

const GITLAB_PULLS = '/api/v4/projects/42/merge_requests';
const gitLab: Provider = {
  spec: ({ ...rest } = {}) => ({ gitlab: { api: API, project: '42', tokenRef: TOKEN_REF, ...rest } }),
  pulls: (pulls) =>
    pulls.map(({ number, title, branch, target, head, author, labels }) => ({
      id: number + 1000,
      iid: number,
      title,
      source_branch: branch,
      target_branch: target,
      sha: head,
      author: { username: author },
      labels,
    })),
  path: GITLAB_PULLS,
};

compareScenarios('pulls-gitlab', {
  ...prefixed('all', commonCases(gitLab)),
  ...prefixed('labels', labelCases(gitLab)),
  opened: setup(gitLab.spec({ pullRequestState: 'opened' }), [json(GITLAB_PULLS, gitLab.pulls(PULLS))]),
  'a project by path': setup(gitLab.spec({ project: 'example/web.site/guest book' }), [
    json('/api/v4/projects/example%2Fweb%2Esite%2Fguest%20book/merge_requests', gitLab.pulls(PULLS)),
  ]),
  'labels with special characters': setup(gitLab.spec({ labels: ['a b', 'c,d', 'e&f'] }), [
    json(GITLAB_PULLS, gitLab.pulls(PULLS)),
  ]),
  'several pages': setup(gitLab.spec(), [
    json(`${GITLAB_PULLS}?page=2&per_page=100`, gitLab.pulls(PULLS.slice(1))),
    json(GITLAB_PULLS, gitLab.pulls(PULLS.slice(0, 1)), { headers: { 'X-Next-Page': '2' } }),
  ]),
  'without a token': setup(gitLab.spec({ tokenRef: null }), [json(GITLAB_PULLS, gitLab.pulls(PULLS))]),
});

// -----------------------------------------------------------------------------------------------------------------
// Gitea

const gitea: Provider = {
  spec: (rest) => ({
    gitea: { api: API, owner: 'example', repo: 'guestbook', tokenRef: TOKEN_REF, ...rest },
  }),
  pulls: (pulls) =>
    pulls.map(({ number, title, branch, target, head, author, labels }) => ({
      id: number + 1000,
      number,
      title,
      head: { ref: branch, label: branch, sha: head },
      base: { ref: target, label: target },
      user: { login: author },
      labels: labels.map((name, index) => ({ id: index, name })),
    })),
  path: '/api/v1/repos/example/guestbook/pulls',
  extra: [json('/api/v1/version', { version: '1.22.0' })],
};
const giteaRoutes = [...(gitea.extra ?? []), json(gitea.path, gitea.pulls(PULLS))];

compareScenarios(
  'pulls-gitea',
  {
    ...prefixed('all', commonCases(gitea)),
    ...prefixed('labels', labelCases(gitea)),
    insecure: setup(gitea.spec({ insecure: true }), giteaRoutes),
    'without a token': setup(gitea.spec({ tokenRef: null }), giteaRoutes),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// Bitbucket Server

const bitbucketServer: Provider = {
  spec: ({ tokenRef = TOKEN_REF, ...rest }: { tokenRef?: object } = {}) => ({
    bitbucketServer: {
      api: API,
      project: 'EX',
      repo: 'guestbook',
      basicAuth: { username: 'guest', passwordRef: tokenRef },
      ...rest,
    },
  }),
  pulls: (pulls) => ({
    size: pulls.length,
    limit: 100,
    isLastPage: true,
    start: 0,
    values: pulls.map(({ number, title, branch, target, head, author }) => ({
      id: number,
      title,
      fromRef: { id: `refs/heads/${branch}`, displayId: branch, latestCommit: head },
      toRef: { id: `refs/heads/${target}`, displayId: target, latestCommit: sha('0') },
      author: { user: { name: author } },
    })),
  }),
  path: '/rest/api/1.0/projects/EX/repos/guestbook/pull-requests',
};
const serverRoute = json(bitbucketServer.path, bitbucketServer.pulls(PULLS));

compareScenarios(
  'pulls-bitbucket-server',
  {
    ...prefixed('all', commonCases(bitbucketServer)),
    'with a bearer token': setup(
      bitbucketServer.spec({ basicAuth: null, bearerToken: { tokenRef: TOKEN_REF } }),
      [serverRoute],
    ),
    'without a login': setup(bitbucketServer.spec({ basicAuth: null }), [serverRoute]),
    'an API path in the URL': setup(bitbucketServer.spec({ api: `${API}/rest/` }), [serverRoute]),
    'several pages': setup(bitbucketServer.spec(), [
      json(`${bitbucketServer.path}?limit=100&start=1`, bitbucketServer.pulls(PULLS.slice(1))),
      json(bitbucketServer.path, {
        ...(bitbucketServer.pulls(PULLS.slice(0, 1)) as object),
        isLastPage: false,
        nextPageStart: 1,
      }),
    ]),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// Bitbucket Cloud

const bitbucketCloud: Provider = {
  spec: ({ tokenRef = TOKEN_REF, ...rest }: { tokenRef?: object } = {}) => ({
    bitbucket: { api: API, owner: 'example', repo: 'guestbook', bearerToken: { tokenRef }, ...rest },
  }),
  pulls: (pulls) => ({
    size: pulls.length,
    pagelen: 10,
    page: 1,
    values: pulls.map(({ number, title, branch, target, head, author }) => ({
      id: number,
      title,
      source: { branch: { name: branch }, commit: { hash: head } },
      destination: { branch: { name: target } },
      author: { nickname: author },
    })),
  }),
  path: '/repositories/example/guestbook/pullrequests/',
};
const cloudRoute = json(bitbucketCloud.path, bitbucketCloud.pulls(PULLS));

compareScenarios(
  'pulls-bitbucket-cloud',
  {
    ...prefixed('all', commonCases(bitbucketCloud)),
    'with a password': setup(
      bitbucketCloud.spec({
        bearerToken: null,
        basicAuth: { username: 'guest', passwordRef: TOKEN_REF },
      }),
      [cloudRoute],
    ),
    'without a login': setup(bitbucketCloud.spec({ bearerToken: null }), [cloudRoute]),
    'several pages': setup(bitbucketCloud.spec(), [
      json(`${bitbucketCloud.path}?page=2`, bitbucketCloud.pulls(PULLS.slice(1))),
      json(bitbucketCloud.path, {
        ...(bitbucketCloud.pulls(PULLS.slice(0, 1)) as object),
        next: `${API}${bitbucketCloud.path}?page=2`,
      }),
    ]),
    'an answer without values': setup(bitbucketCloud.spec(), [json(bitbucketCloud.path, { x: 1 })]),
    'values that are not a list': setup(bitbucketCloud.spec(), [json(bitbucketCloud.path, { values: 'x' })]),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// Azure DevOps

const azurePull = (
  { number, title, branch, target, head, author, labels }: Required<Pull>,
  rest: object = {},
): object => ({
  repository: { id: '00000001-aaaa-4bbb-8ccc-000000000000', name: 'guestbook' },
  pullRequestId: number,
  title,
  sourceRefName: `refs/heads/${branch}`,
  targetRefName: `refs/heads/${target}`,
  lastMergeSourceCommit: { commitId: head },
  createdBy: { uniqueName: `${author}@example.com` },
  labels: labels.map((name) => ({ name, active: true })),
  ...rest,
});
const azure: Provider = {
  spec: (rest) => ({
    azuredevops: {
      api: API,
      organization: 'example',
      project: 'team',
      repo: 'guestbook',
      tokenRef: TOKEN_REF,
      ...rest,
    },
  }),
  pulls: (pulls) => ({ count: pulls.length, value: pulls.map((pull) => azurePull(pull)) }),
  path: '/example/team/_apis/git/pullrequests',
  extra: azureRoutes,
};
const azureSetup = (pulls: object[]): WorldInput =>
  setup(azure.spec(), [...azureRoutes, json(azure.path, { count: pulls.length, value: pulls })]);
const missingProject = (status: number): Route[] => [
  ...azureRoutes,
  json(
    azure.path,
    {
      $id: '1',
      message: 'TF200016: The following project does not exist: team.',
      typeKey: 'ProjectDoesNotExistWithNameException',
    },
    { status },
  ),
];

compareScenarios(
  'pulls-azure-devops',
  {
    ...prefixed('all', commonCases(azure)),
    ...prefixed('labels', labelCases(azure)),
    'without a token': setup(azure.spec({ tokenRef: null }), [
      ...azureRoutes,
      json(azure.path, azure.pulls(PULLS)),
    ]),
    'a missing project': setup(azure.spec(), missingProject(404)),
    'a missing project to skip': setup(azure.spec(), missingProject(400), {
      generator: { continueOnRepoNotFoundError: true },
    }),
    'incomplete pull requests': azureSetup(
      PULLS.slice(0, 1).flatMap((pull) => [
        azurePull(pull, { repository: { name: 'other' } }),
        azurePull(pull, { repository: null }),
        azurePull(pull, { pullRequestId: null }),
        azurePull(pull, { sourceRefName: null }),
        azurePull(pull, { targetRefName: null }),
        azurePull(pull, { lastMergeSourceCommit: null }),
        azurePull(pull, { lastMergeSourceCommit: {} }),
        azurePull(pull, { labels: null }),
      ]),
    ),
    'other names': azureSetup(
      PULLS.slice(0, 1).flatMap((pull) => [
        azurePull(pull, { createdBy: { uniqueName: 'EXAMPLE\\alice' } }),
        azurePull(pull, { pullRequestId: 2, sourceRefName: 'refs/tags/refs/heads/x', targetRefName: 'y' }),
      ]),
    ),
  },
  FEWER_REQUESTS,
);
