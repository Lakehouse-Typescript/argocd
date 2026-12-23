/** Sends webhook events here and to the original, and compares the answers and which ApplicationSets are refreshed. */
import { createHmac } from 'node:crypto';
import { stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { API, json, TOKEN, TOKEN_REF } from './providers.ts';
import { appSet, compareScenarios, configMap, secret, template } from './scenarios.ts';
import type { Step, WorldInput } from './world.ts';

const GITHUB = 'https://github.com/example/guestbook';
const GITLAB = 'https://gitlab.com/example/guestbook';
const AZURE = 'https://dev.azure.com/example/shop/_git/guestbook';

const set = (name: string, ...generators: object[]): KubernetesObject =>
  appSet({ generators, template: template('x') }, { name, uid: `${name}-uid` });

const git = (repoURL: string, revision = 'HEAD'): object => ({
  git: { repoURL, revision, directories: [{ path: '*' }] },
});
const gitHubPulls = (owner: string, repo: string, rest: object = {}): object => ({
  pullRequest: { github: { owner, repo, ...rest } },
});
const gitLabPulls = (project: string, rest: object = {}): object => ({
  pullRequest: { gitlab: { project, pullRequestState: 'opened', ...rest } },
});
const azurePulls = (project: string, repo: string): object => ({
  pullRequest: { azuredevops: { organization: 'example', project, repo } },
});
const oci = (repoURL: string, revision: string): object => ({
  oci: { repoURL, revision, directories: [{ path: '*' }] },
});
const plugin = { plugin: { configMapRef: { name: 'plugin' } } };
const matrix = (...generators: object[]): object => ({ matrix: { generators } });
const merge = (...generators: object[]): object => ({ merge: { mergeKeys: ['name'], generators } });
const list = (...elements: object[]): object => ({ list: { elements } });
const scmProvider = {
  scmProvider: { github: { organization: 'example', api: `${API}/`, tokenRef: TOKEN_REF } },
};

const SETS: KubernetesObject[] = [
  set('git-github', git(GITHUB)),
  set('git-github-copy', git(`${GITHUB}-copy`)),
  set('git-github-suffix', git(`${GITHUB}.git`)),
  set('git-github-case', git('https://GitHub.com/Example/Guestbook')),
  set('git-github-plain', git('github.com/example/guestbook')),
  set('git-github-scp', git('git@github.com:example/guestbook.git')),
  set('git-github-ssh', git('ssh://git@github.com/example/guestbook')),
  set('git-github-alt-ssh', git('ssh://git@ssh.github.com:443/example/guestbook')),
  set('git-github-password', git('https://user:pw@github.com/example/guestbook')),
  set('git-github-dev', git(GITHUB, 'env/dev')),
  set('git-github-dev-ref', git(GITHUB, 'refs/heads/env/dev')),
  set('git-github-main', git(GITHUB, 'main')),
  set('git-github-tag', git(GITHUB, 'refs/tags/v1.0.0')),
  set('git-github-empty', git(GITHUB, '')),
  set('git-gitlab', git(GITLAB)),
  set('git-gitlab-ssh', git('ssh://git@gitlab.com/example/guestbook')),
  set('git-gitlab-alt-ssh', git('ssh://git@altssh.gitlab.com:443/example/guestbook')),
  set('git-azure', git(AZURE)),
  set('second-generator', list({ name: 'a' }), git(GITHUB)),
  set('pulls-github', gitHubPulls('EXAMPLE', 'Guestbook')),
  set('pulls-github-api', gitHubPulls('example', 'guestbook', { api: 'https://api.github.com' })),
  set(
    'pulls-github-other-api',
    gitHubPulls('example', 'guestbook', { api: 'https://git.example.com/api/v3' }),
  ),
  set('pulls-github-other', gitHubPulls('example', 'other')),
  set('pulls-gitlab', gitLabPulls('4711')),
  set('pulls-gitlab-path', gitLabPulls('example/guestbook')),
  set('pulls-gitlab-path-case', gitLabPulls('Example/Guestbook')),
  set('pulls-gitlab-path-other', gitLabPulls('example/other')),
  set('pulls-gitlab-other-api', gitLabPulls('4711', { api: 'https://git.example.com' })),
  set('pulls-gitlab-same-api', gitLabPulls('4711', { api: 'https://gitlab.com:443/api' })),
  set('pulls-gitlab-wrong-api', gitLabPulls('4711', { api: 'https://git lab.com' })),
  set('pulls-azure', azurePulls('shop', 'guestbook')),
  set('pulls-azure-case', azurePulls('Shop', 'guestbook')),
  set('plugin', plugin),
  set('oci', oci('oci://ghcr.io/example/guestbook', '1.0.0')),
  set('oci-plain', oci('ghcr.io/Example/Guestbook/', '1.0.0')),
  set('oci-range', oci('oci://ghcr.io/example/guestbook', '^1.0')),
  set('oci-other-range', oci('oci://ghcr.io/example/guestbook', '>= 2.0')),
  set('oci-other', oci('oci://ghcr.io/example/other', '1.0.0')),
  set('matrix-git', matrix(git(GITHUB), list({ name: 'a' }))),
  set('matrix-git-second', matrix(list({ name: 'a' }), git(GITHUB))),
  set(
    'matrix-git-rendered',
    matrix(list({ repo: 'other' }, { repo: 'guestbook' }), git('https://github.com/example/{{repo}}')),
  ),
  set('matrix-git-not-rendered', matrix(list({ repo: 'other' }), git('https://github.com/example/{{repo}}'))),
  set('matrix-without-parameters', matrix(list(), git(GITHUB))),
  set('matrix-one', matrix(git(GITHUB))),
  set('matrix-three', matrix(git(GITHUB), list({ name: 'a' }), list({ name: 'b' }))),
  set('matrix-plugin-first', matrix(plugin, list({ name: 'a' }))),
  set('matrix-plugin-second', matrix(list({ name: 'a' }), plugin)),
  set('matrix-pulls', matrix(gitHubPulls('example', 'guestbook'), list({ name: 'a' }))),
  set('matrix-pulls-gitlab', matrix(list({ project: '4711' }), gitLabPulls('{{project}}'))),
  set('matrix-scm', matrix(scmProvider, git('{{url}}'))),
  set('matrix-scm-pulls', matrix(scmProvider, gitHubPulls('{{organization}}', '{{repository}}'))),
  set('matrix-nested', matrix(matrix(git(GITHUB), list({ name: 'a' })), list({ name: 'b' }))),
  set(
    'matrix-nested-second',
    matrix(
      list({ repo: 'guestbook' }),
      matrix(git('https://github.com/example/{{repo}}'), list({ name: 'b' })),
    ),
  ),
  set('matrix-nested-merge', matrix(merge(git(GITHUB), list({ name: 'a' })), list({ name: 'b' }))),
  set('matrix-nested-invalid', matrix({ matrix: { generators: 'x' } }, git(GITHUB))),
  set('matrix-first-fails', matrix({ clusterDecisionResource: { configMapRef: 'missing' } }, git(GITHUB))),
  set('merge-git', merge(git(GITHUB), list({ name: 'a' }))),
  set('merge-git-second', merge(list({ name: 'a' }), git(GITHUB))),
  set('merge-plugin', merge(plugin, list({ name: 'a' }))),
  set('merge-pulls', merge(gitHubPulls('example', 'guestbook'), list({ name: 'a' }))),
  set('merge-nested', merge(merge(git(GITHUB), list({ name: 'a' })), list({ name: 'b' }))),
  set('merge-nested-matrix', merge(matrix(list({ name: 'a' }), plugin), list({ name: 'b' }))),
  set('merge-oci', merge(oci('oci://ghcr.io/example/guestbook', '1.0.0'), list({ name: 'b' }))),
  {
    ...appSet(
      {
        goTemplate: true,
        generators: [matrix(list({ repo: 'guestbook' }), git('https://github.com/example/{{.repo}}'))],
        template: template('x'),
      },
      { name: 'matrix-go-template', uid: 'g' },
    ),
  },
  appSet(
    {
      goTemplate: true,
      goTemplateOptions: ['missingkey=error'],
      generators: [matrix(list({ a: 'b' }), git('https://github.com/example/{{.repo}}')), git(GITHUB)],
      template: template('x'),
    },
    { name: 'matrix-go-template-fails', uid: 'h' },
  ),
];

const ROUTES = [
  json('/orgs/example/repos?per_page=100', [
    {
      id: 1,
      name: 'guestbook',
      owner: { login: 'example' },
      clone_url: `${GITHUB}.git`,
      ssh_url: 'git@github.com:example/guestbook.git',
      default_branch: 'main',
    },
  ]),
  json('/repos/example/guestbook/branches/main', { name: 'main', commit: { sha: 'a'.repeat(40) } }),
];

const gitHubPush = (ref: string, rest: object = {}): object => ({
  ref,
  before: 'a'.repeat(40),
  after: 'b'.repeat(40),
  repository: { html_url: GITHUB, default_branch: 'main', ...rest },
  commits: [{ added: ['a.yaml'], modified: [], removed: [] }],
});

const gitHubPull = (action: string, rest: object = {}): object => ({
  action,
  number: 1,
  repository: {
    name: 'guestbook',
    url: 'https://api.github.com/repos/example/guestbook',
    owner: { login: 'example' },
    ...rest,
  },
});

const gitLabPush = (rest: object = {}): object => ({
  object_kind: 'push',
  event_name: 'push',
  ref: 'refs/heads/main',
  project: { web_url: GITLAB, default_branch: 'main', path_with_namespace: 'example/guestbook' },
  ...rest,
});

const gitLabPull = (action: string, rest: object = {}): object => ({
  object_kind: 'merge_request',
  project: { web_url: GITLAB, path_with_namespace: 'example/guestbook' },
  object_attributes: { action, target_project_id: 4711 },
  ...rest,
});

const azurePush = (name = 'refs/heads/main', rest: object = {}): object => ({
  eventType: 'git.push',
  resource: {
    refUpdates: [{ name, oldObjectId: 'a'.repeat(40), newObjectId: 'b'.repeat(40) }],
    repository: { remoteUrl: AZURE, defaultBranch: 'refs/heads/main', name: 'guestbook' },
    ...rest,
  },
});

const azurePull = (eventType: string): object => ({
  eventType,
  resource: { repository: { name: 'guestbook', project: { name: 'shop' } } },
});

const packageEvent = (tag: string, { action = 'published', type = 'container' } = {}): object => ({
  action,
  package: {
    name: 'guestbook',
    package_type: type,
    owner: { login: 'example' },
    package_version: { container_metadata: { tag: { name: tag } } },
  },
});

type Send = Extract<Step, { op: 'webhook' }>;

const send = (headers: Record<string, string>, body: object | string, rest: Partial<Send> = {}): Send => ({
  op: 'webhook',
  headers,
  body: typeof body === 'string' ? body : stringifyJson(body),
  ...rest,
});

const gitHub = (event: string, body: object | string, headers: Record<string, string> = {}): Send =>
  send({ 'X-GitHub-Event': event, ...headers }, body);
const gitLab = (event: string, body: object | string, headers: Record<string, string> = {}): Send =>
  send({ 'X-Gitlab-Event': event, ...headers }, body);
const azure = (body: object | string, headers: Record<string, string> = {}): Send =>
  send({ 'X-Vss-Activityid': 'x', ...headers }, body);

/** One event for all kinds of ApplicationSets. */
const everywhere = (step: Send): WorldInput => ({
  objects: [
    ...SETS,
    TOKEN,
    configMap('plugin', { baseUrl: 'http://plugin.example.com', token: '$token:token' }),
  ],
  routes: ROUTES,
  repos: { [`${GITHUB}@HEAD`]: { directories: ['a'] } },
  steps: [step],
});

compareScenarios(
  'webhook-events',
  {
    'GitHub: push to the default branch': everywhere(gitHub('push', gitHubPush('refs/heads/main'))),
    'GitHub: push to another branch': everywhere(gitHub('push', gitHubPush('refs/heads/env/dev'))),
    'GitHub: push of a tag': everywhere(gitHub('push', gitHubPush('refs/tags/v1.0.0'))),
    'GitHub: push to a ref with another form': everywhere(gitHub('push', gitHubPush('env/dev'))),
    'GitHub: push without a ref': everywhere(gitHub('push', gitHubPush(''))),
    'GitHub: push without anything': everywhere(gitHub('push', {})),
    'GitHub: push with a wrong URL': everywhere(
      gitHub('push', gitHubPush('refs/heads/main', { html_url: 'https://github.com/%zz' })),
    ),
    'GitHub: ping': everywhere(gitHub('ping', { zen: 'Keep it simple.', hook_id: 1 })),
    ...Object.fromEntries(
      ['opened', 'closed', 'synchronize', 'labeled', 'reopened', 'unlabeled', 'assigned', ''].map(
        (action) => [
          `GitHub: pull request ${action}`,
          everywhere(gitHub('pull_request', gitHubPull(action))),
        ],
      ),
    ),
    'GitHub: pull request in another API': everywhere(
      gitHub(
        'pull_request',
        gitHubPull('opened', { url: 'https://git.example.com/api/v3/repos/example/guestbook' }),
      ),
    ),
    'GitHub: package': everywhere(gitHub('package', packageEvent('1.0.0'))),
    'GitHub: package with a newer tag': everywhere(gitHub('package', packageEvent('1.2.0'))),
    'GitHub: package with a tag that is no version': everywhere(gitHub('package', packageEvent('latest'))),
    'GitHub: package without a tag': everywhere(gitHub('package', packageEvent(''))),
    'GitHub: package of another kind': everywhere(gitHub('package', packageEvent('1.0.0', { type: 'npm' }))),
    'GitHub: package in capitals': everywhere(
      gitHub('package', packageEvent('1.0.0', { type: 'CONTAINER' })),
    ),
    'GitHub: deleted package': everywhere(gitHub('package', packageEvent('1.0.0', { action: 'deleted' }))),
    'GitLab: push': everywhere(gitLab('Push Hook', gitLabPush())),
    'GitLab: push to another branch': everywhere(gitLab('Push Hook', gitLabPush({ ref: 'refs/heads/dev' }))),
    'GitLab: push of a tag': everywhere(
      gitLab('Tag Push Hook', gitLabPush({ object_kind: 'tag_push', ref: 'refs/tags/v1.0.0' })),
    ),
    'GitLab: push as a system hook': everywhere(gitLab('System Hook', gitLabPush())),
    'GitLab: push as a system hook without a kind': everywhere(
      gitLab('System Hook', gitLabPush({ object_kind: '' })),
    ),
    ...Object.fromEntries(
      ['open', 'close', 'reopen', 'update', 'merge', 'approved'].map((action) => [
        `GitLab: merge request ${action}`,
        everywhere(gitLab('Merge Request Hook', gitLabPull(action))),
      ]),
    ),
    'GitLab: merge request as a system hook': everywhere(gitLab('System Hook', gitLabPull('open'))),
    'GitLab: merge request with a wrong URL': everywhere(
      gitLab('Merge Request Hook', gitLabPull('open', { project: { web_url: ':' } })),
    ),
    'Azure DevOps: push': everywhere(azure(azurePush())),
    'Azure DevOps: push to another branch': everywhere(azure(azurePush('refs/heads/dev'))),
    'Azure DevOps: push without a ref': everywhere(azure(azurePush('', { refUpdates: [] }))),
    ...Object.fromEntries(
      ['created', 'updated', 'merged'].map((action) => [
        `Azure DevOps: pull request ${action}`,
        everywhere(azure(azurePull(`git.pullrequest.${action}`))),
      ]),
    ),
    'Azure DevOps: build': everywhere(azure({ eventType: 'build.complete' })),
  },
  { mayAskLess: true },
);

/** `argocd-secret` with secrets for webhooks. */
const WEBHOOK_SECRETS = secret(
  'argocd-secret',
  {
    'server.secretkey': 'x',
    'webhook.github.secret': 'github-secret',
    'webhook.gitlab.secret': '$webhooks:gitlab',
    'webhook.azuredevops.username': 'guestbook',
    'webhook.azuredevops.password': 'azure-password',
  },
  { labels: { 'app.kubernetes.io/part-of': 'argocd' } },
);

const sign = (body: string, key = 'github-secret', prefix = 'sha256='): Record<string, string> => ({
  'X-Hub-Signature-256': prefix + createHmac('sha256', key).update(body).digest('hex'),
});
const login = (text: string): Record<string, string> => ({
  Authorization: `Basic ${Buffer.from(text).toString('base64')}`,
});

const PUSH = stringifyJson(gitHubPush('refs/heads/main'));
const PACKAGE = stringifyJson(packageEvent('1.0.0'));

/** Events for two ApplicationSets, with and without secrets. */
const checked = (...steps: Send[]): Record<string, WorldInput> => {
  const objects = [
    set('git-github', git(GITHUB)),
    set('git-gitlab', git(GITLAB)),
    set('git-azure', git(AZURE)),
  ];
  return {
    '': { objects, steps },
    ' with secrets': {
      objects: [
        WEBHOOK_SECRETS,
        secret('webhooks', { gitlab: 'gitlab-töken' }, { labels: { 'app.kubernetes.io/part-of': 'argocd' } }),
        ...objects,
      ],
      steps,
    },
  };
};

const withAndWithoutSecrets = (cases: Record<string, Send[]>): Record<string, WorldInput> =>
  Object.fromEntries(
    Object.entries(cases).flatMap(([name, steps]) =>
      Object.entries(checked(...steps)).map(([suffix, world]) => [name + suffix, world]),
    ),
  );

const upper = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value.toUpperCase()]));

compareScenarios(
  'webhook-requests',
  withAndWithoutSecrets({
    'unknown sender': [
      send({}, PUSH),
      send({ 'X-Random-Event': 'Push Hook' }, PUSH),
      send({ 'X-Gogs-Event': 'push' }, PUSH),
      send({ 'X-Event-Key': 'repo:push' }, PUSH),
      send({}, '', { method: 'GET' }),
    ],
    'GitHub signature': [
      gitHub('push', PUSH, sign(PUSH)),
      gitHub('push', PUSH, sign(PUSH, 'github-secret', '')),
      gitHub('push', PUSH, sign(PUSH, 'other')),
      gitHub('push', PUSH, upper(sign(PUSH))),
      gitHub('push', PUSH, { 'X-Hub-Signature-256': '' }),
      gitHub('push', PUSH, { 'X-Hub-Signature-256': 'sha256=' }),
      gitHub('push', PUSH, { 'X-Hub-Signature': 'sha1=x' }),
      gitHub('push', `${PUSH} `, sign(PUSH)),
      gitHub('push', PUSH),
      gitHub('push', '', sign('')),
      gitHub('ping', '{}', sign('{}')),
    ],
    'GitHub package signature': [
      gitHub('package', PACKAGE, sign(PACKAGE)),
      gitHub('package', PACKAGE, sign(PACKAGE, 'github-secret', '')),
      gitHub('package', PACKAGE, sign(PACKAGE, 'other')),
      gitHub('package', PACKAGE),
      gitHub('package', '', sign('')),
      gitHub('package', '{', sign('{')),
      gitHub('package', '[]', sign('[]')),
      { ...gitHub('package', PACKAGE, sign(PACKAGE)), method: 'PUT' },
    ],
    'GitHub events and bodies': [
      gitHub('issues', '{}', sign('{}')),
      gitHub('Push', PUSH, sign(PUSH)),
      { ...gitHub('push', PUSH, sign(PUSH)), method: 'PUT' },
      { ...gitHub('push', '', sign('')), method: 'GET' },
      ...['{', '{"ref":}', '[]', 'null', '3', '"<x>"', '{"ref":1}', '{"ref":true}', '{} x', 'x'].map((body) =>
        gitHub('push', body, sign(body)),
      ),
      ...['{', '{"action":[]}', 'null'].map((body) => gitHub('pull_request', body, sign(body))),
      ...['', '{', '[]'].map((body) => gitHub('ping', body, sign(body))),
    ],
    'GitLab token': [
      gitLab('Push Hook', gitLabPush(), { 'X-Gitlab-Token': 'gitlab-töken' }),
      gitLab('Push Hook', gitLabPush(), { 'X-Gitlab-Token': 'other' }),
      gitLab('Push Hook', gitLabPush()),
      gitLab('Issue Hook', {}, { 'X-Gitlab-Token': 'other' }),
    ],
    'Azure DevOps login': [
      azure(azurePush(), login('guestbook:azure-password')),
      azure(azurePush(), {
        Authorization: login('guestbook:azure-password')['Authorization']!.replace('Basic', 'bASIC'),
      }),
      azure(azurePush(), login('guestbook:other')),
      azure(azurePush(), login('other:azure-password')),
      azure(azurePush(), login('guestbook')),
      azure(azurePush(), login('')),
      azure(azurePush(), { Authorization: 'Bearer x' }),
      azure(azurePush(), { Authorization: 'Basic ' }),
      azure(azurePush()),
      { ...azure(azurePush(), login('guestbook:azure-password')), method: 'PUT' },
      { ...azure(azurePush()), method: 'PUT' },
    ],
  }),
);

compareScenarios('webhook-bodies', {
  GitLab: checked(
    gitLab('Issue Hook', '{}'),
    gitLab('Other', '{}'),
    { ...gitLab('Push Hook', gitLabPush()), method: 'PUT' },
    ...['Push Hook', 'Tag Push Hook', 'Merge Request Hook', 'System Hook'].flatMap((event) =>
      ['', '{', '[]', 'null'].map((body) => gitLab(event, body)),
    ),
    ...[
      'tag_push',
      'merge_request',
      'push',
      'project_create',
      'user_add_to_group',
      'other',
      'user_add_to_x',
    ].flatMap((name) => [
      gitLab('System Hook', { event_name: name }),
      gitLab('System Hook', { object_kind: name }),
      gitLab('System Hook', { object_kind: 'other', event_name: name }),
    ]),
  )[''] as WorldInput,
  'Azure DevOps': checked(
    ...[
      '',
      '{',
      '[]',
      'null',
      '{}',
      '{"eventType":1}',
      '{"eventType":"<b>&\'\\""}',
      '{"eventType":"git.push"}',
    ].map((body) => azure(body)),
    azure({ eventType: 'git.pullrequest.commented' }),
  )[''] as WorldInput,
});
