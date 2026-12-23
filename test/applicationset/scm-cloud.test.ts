/** The SCM provider generator with Azure DevOps and AWS CodeCommit, compared with the original. */
import type { Route } from './mock-server.ts';
import {
  API,
  azureRoutes,
  everyField,
  FEWER_REQUESTS,
  filterCases,
  json,
  prefixed,
  type Setup,
  scm,
  sha,
  TOKEN_REF,
} from './providers.ts';
import { compareScenarios } from './scenarios.ts';
import type { WorldInput } from './world.ts';

// -----------------------------------------------------------------------------------------------------------------
// Azure DevOps

const id = (n: number): string => `0000000${n}-AAAA-4bbb-8ccc-000000000000`;
const azureRepo = (n: number, name: string, rest: object = {}): object => ({
  id: id(n),
  name,
  defaultBranch: 'refs/heads/main',
  remoteUrl: `https://dev.example.com/example/team/_git/${name}`,
  ...rest,
});
const azureBranch = (name: string, char: string): object => ({ name, commit: { commitId: sha(char) } });
const list = (...value: object[]): object => ({ count: value.length, value });
const failure = (typeKey: string, message = 'TF000: something is wrong'): object => ({
  $id: '1',
  innerException: null,
  message,
  typeName: `Microsoft.TeamFoundation.${typeKey}`,
  typeKey,
  errorCode: 0,
  eventId: 3000,
});

const REPOS = '/example/team/_apis/git/repositories';
const lower = (n: number): string => id(n).toLowerCase();
const AZURE_ROUTES = [
  ...azureRoutes,
  json(
    REPOS,
    list(azureRepo(1, 'guestbook'), azureRepo(2, 'other'), azureRepo(3, 'empty', { defaultBranch: null })),
  ),
  json(`${REPOS}/guestbook/stats/branches`, list(azureBranch('main', 'a'), azureBranch('dev/x', 'b'))),
  json(`${REPOS}/other/stats/branches`, list(azureBranch('main', 'c'))),
  json(`${REPOS}/guestbook/stats/branches?name=main`, azureBranch('main', 'a')),
  json(`${REPOS}/other/stats/branches?name=main`, azureBranch('main', 'c')),
  json(`${REPOS}/${lower(1)}/items?path=deploy&versionDescriptor.version=main`, { path: '/deploy' }),
  json(`${REPOS}/${lower(1)}/items?path=deploy%2Fapp.yaml&versionDescriptor.version=main`, {
    path: '/deploy/app.yaml',
  }),
  json(`${REPOS}/${lower(1)}/items`, failure('GitItemNotFoundException'), { status: 404 }),
  json(`${REPOS}/${lower(2)}/items`, failure('GitItemNotFoundException'), { status: 404 }),
];
const azure = (rest: object = {}): object => ({
  azureDevOps: { api: API, organization: 'example', teamProject: 'team', accessTokenRef: TOKEN_REF, ...rest },
});
const only = (...routes: Route[]): Route[] => [...azureRoutes, ...routes];

compareScenarios(
  'scm-azure-devops',
  {
    'default branches': scm(azure(), AZURE_ROUTES),
    'all branches': scm(azure({ allBranches: true }), AZURE_ROUTES),
    'a URL that ends in a slash': scm(azure({ api: `${API}/` }), AZURE_ROUTES),
    'without a token': scm(azure({ accessTokenRef: null }), AZURE_ROUTES),
    'with an empty token': scm(azure({ accessTokenRef: { secretName: 'none', key: 'x' } }), AZURE_ROUTES),
    'with Go templates': scm(azure(), AZURE_ROUTES, { set: everyField }),
    ...prefixed('filters', filterCases(azure, AZURE_ROUTES)),
    'incomplete repositories': scm(
      azure(),
      only(
        json(
          REPOS,
          list(
            azureRepo(1, 'a', { name: null }),
            azureRepo(2, 'b', { remoteUrl: null }),
            azureRepo(3, 'c', { id: null }),
            azureRepo(4, 'd', { defaultBranch: '' }),
          ),
        ),
        json(`${REPOS}/d/stats/branches`, azureBranch('x', 'a')),
      ),
    ),
    'an unknown project': scm(
      azure(),
      only(json(REPOS, failure('ProjectDoesNotExistWithNameException', 'TF200016: none'), { status: 404 })),
    ),
    'no access': scm(azure(), only({ path: REPOS, status: 401, body: '' })),
    'an error as text': scm(
      azure(),
      only({ path: REPOS, status: 500, body: 'out of order', headers: { 'Content-Type': 'text/plain' } }),
    ),
    'an error without a message': scm(azure(), only(json(REPOS, { x: 1 }, { status: 500 }))),
    'an error of a proxy': scm(
      azure(),
      only(json(REPOS, { count: 1, value: { Message: 'no' } }, { status: 400 })),
    ),
    'a disabled repository': scm(azure(), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, failure('GitRepositoryNotFoundException'), { status: 404 }),
      json(`${REPOS}/other/stats/branches`, azureBranch('main', 'c')),
    ]),
    'a disabled repository with all branches': scm(azure({ allBranches: true }), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, failure('GitRepositoryNotFoundException'), { status: 404 }),
      json(`${REPOS}/other/stats/branches`, list(azureBranch('main', 'c'))),
    ]),
    'branches that fail': scm(azure({ allBranches: true }), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, failure('OtherException'), { status: 400 }),
    ]),
    'a default branch that fails': scm(azure(), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, failure('OtherException'), { status: 400 }),
    ]),
    'a branch without a commit': scm(azure(), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, { name: 'main' }),
    ]),
    'no branches': scm(azure({ allBranches: true }), [
      ...AZURE_ROUTES.slice(0, 3),
      json(`${REPOS}/guestbook/stats/branches`, list()),
      json(`${REPOS}/other/stats/branches`, list(azureBranch('main', 'c'))),
    ]),
    'a path that fails': scm(
      azure(),
      [
        ...AZURE_ROUTES.slice(0, 3),
        json(`${REPOS}/guestbook/stats/branches`, azureBranch('main', 'a')),
        json(`${REPOS}/other/stats/branches`, azureBranch('main', 'c')),
        json(`${REPOS}/${lower(1)}/items`, failure('OtherException'), { status: 404 }),
      ],
      { generator: { filters: [{ pathsExist: ['deploy'] }] } },
    ),
  },
  FEWER_REQUESTS,
);

// -----------------------------------------------------------------------------------------------------------------
// AWS CodeCommit

const aws = (operation: string, body: unknown, rest: Partial<Route> = {}): Route =>
  json('/', body, { method: `AWS:${operation}`, ...rest });
const metadata = (name: string, rest: object = {}): object => ({
  repositoryMetadata: {
    accountId: '123456789012',
    repositoryId: `id-of-${name}`,
    repositoryName: name,
    defaultBranch: 'main',
    cloneUrlHttp: `https://git-codecommit.eu-west-1.amazonaws.com/v1/repos/${name}`,
    cloneUrlSsh: `ssh://git-codecommit.eu-west-1.amazonaws.com/v1/repos/${name}`,
    ...rest,
  },
});
const LIST = aws('ListRepositories', { repositories: [{ repositoryName: 'guestbook', repositoryId: '1' }] });
const GUESTBOOK = aws('GetRepository', metadata('guestbook'));
const FOLDER = aws('GetFolder', {
  commitId: 'x',
  folderPath: '/',
  files: [{ relativePath: 'app.yaml' }],
  subFolders: [{ relativePath: 'deploy' }],
  subModules: [{ relativePath: 'module' }],
  symbolicLinks: [{ relativePath: 'link' }],
});
const refused = (operation: string, type: string, status = 400): Route =>
  aws(operation, { __type: `com.amazonaws.codecommit#${type}`, message: 'not possible' }, { status });

const ENV = {
  AWS_ENDPOINT_URL: '{{server}}',
  AWS_REGION: 'eu-west-1',
  AWS_ACCESS_KEY_ID: 'guestbook-key',
  AWS_SECRET_ACCESS_KEY: 'guestbook-secret',
};
const commit = (routes: Route[], spec: object = {}, setup: Setup = {}): WorldInput =>
  scm({ awsCodeCommit: spec }, routes, { ...setup, world: { env: ENV, ...setup.world } });
const byPath = (path: string, folder: Route = FOLDER): WorldInput =>
  commit([LIST, GUESTBOOK, folder], {}, { generator: { filters: [{ pathsExist: [path] }] } });
// Never two keys: the original sends them in a random order.
const tags = [
  { key: 'team', value: 'web' },
  { key: 'team' },
  { key: 'team', value: 'app' },
  { key: 'stage', value: '' },
];
const resources = (...arns: string[]): Route =>
  aws('GetResources', { ResourceTagMappingList: arns.map((ResourceARN) => ({ ResourceARN, Tags: [] })) });

compareScenarios(
  'scm-aws-codecommit',
  {
    'default branches': commit([LIST, GUESTBOOK]),
    'all branches': commit([LIST, GUESTBOOK, aws('ListBranches', { branches: ['main', 'dev/x'] })], {
      allBranches: true,
    }),
    'another region': commit([LIST, GUESTBOOK], { region: 'us-east-1' }),
    'with HTTPS': commit([LIST, GUESTBOOK], {}, { generator: { cloneProtocol: 'https' } }),
    'with FIPS': commit([LIST, GUESTBOOK], {}, { generator: { cloneProtocol: 'https-fips' } }),
    'with FIPS already': commit(
      [
        LIST,
        aws(
          'GetRepository',
          metadata('x', { cloneUrlHttp: 'https://git-codecommit-fips.eu-west-1.amazonaws.com/x' }),
        ),
      ],
      {},
      { generator: { cloneProtocol: 'https-fips' } },
    ),
    'with FIPS and another host': commit(
      [LIST, aws('GetRepository', metadata('x', { cloneUrlHttp: 'https://git.example.com/x' }))],
      {},
      { generator: { cloneProtocol: 'https-fips' } },
    ),
    'with SSH': commit([LIST, GUESTBOOK], {}, { generator: { cloneProtocol: 'ssh' } }),
    'with another protocol': commit([LIST, GUESTBOOK], {}, { generator: { cloneProtocol: 'ftp' } }),
    'with Go templates': commit([LIST, GUESTBOOK], {}, { set: everyField }),
    'without a default branch': commit([
      LIST,
      aws('GetRepository', metadata('x', { defaultBranch: undefined })),
    ]),
    'by tags': commit(
      [
        resources('arn:aws:codecommit:eu-west-1:123456789012:guestbook', 'arn:aws:codecommit:x', 'nonsense'),
        GUESTBOOK,
      ],
      { tagFilters: tags.slice(0, 3) },
    ),
    'by an empty tag': commit([resources('arn:aws:codecommit:eu-west-1:123456789012:guestbook'), GUESTBOOK], {
      tagFilters: tags.slice(3),
    }),
    'by repository': commit([LIST, GUESTBOOK], {}, { generator: { filters: [{ repositoryMatch: '^x' }] } }),
    'by branch': commit(
      [LIST, GUESTBOOK, aws('ListBranches', { branches: ['main', 'dev/x'] })],
      { allBranches: true },
      { generator: { filters: [{ branchMatch: '^dev' }] } },
    ),
    'by a file': byPath('app.yaml'),
    'by a folder': byPath('deploy'),
    'by a folder in a folder': byPath('some/where/deploy/'),
    'by a module': byPath('/module'),
    'by a link': byPath('./x/../link'),
    'by a missing file': byPath('none.yaml'),
    'by the root': byPath('/'),
    'by the root as a dot': byPath('./'),
    'by a path above the root': byPath('../../deploy'),
    'by a missing folder': byPath('some/deploy', refused('GetFolder', 'FolderDoesNotExistException')),
    'by a missing commit': byPath('some/deploy', refused('GetFolder', 'CommitDoesNotExistException')),
    'by a missing repository': byPath('some/deploy', refused('GetFolder', 'RepositoryDoesNotExistException')),
  },
  FEWER_REQUESTS,
);
