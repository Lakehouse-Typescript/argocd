/** Repositories and pull requests of Bitbucket Server, now called Data Center. */
import type {
  PullRequestGeneratorBitbucketServer,
  SCMProviderGeneratorBitbucketServer,
} from '../../api/types.ts';
import { ArgoError, errorMessage, isArgoError, wrapError } from '../../errors.ts';
import { GoInt } from '../../gotemplate/index.ts';
import { getArray, getNumber, getPath, getString } from '../../json/index.ts';
import {
  type ApiClient,
  allPages,
  answerJson,
  pathEscape,
  pathEscapeAll,
  type Query,
  type ScmAnswer,
} from './http.ts';
import {
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  type ScmRepository,
  unknownProtocol,
} from './types.ts';

/** Without these headers the server suspects a forged request from a browser. */
export const BITBUCKET_SERVER_HEADERS = {
  'x-atlassian-token': 'no-check',
  'x-requested-with': 'XMLHttpRequest',
};

/** The URL of the API for the URL in an ApplicationSet, which may end in `/rest`. */
export const bitbucketServerApiUrl = (server: string): string =>
  `${server.replace(/\/rest\/$/, '/rest').replace(/(?<!\/rest)$/, '/rest')}/api/1.0/`;

const repositoryPath = (project: string, repository: string): string =>
  `projects/${pathEscape(project)}/repos/${pathEscape(repository)}`;

/** Finds the repositories of a Bitbucket Server project. */
export function bitbucketServerProvider(
  spec: SCMProviderGeneratorBitbucketServer,
  client: ApiClient,
): ScmProvider {
  const { project, allBranches } = spec;
  return {
    async listRepositories(cloneProtocol) {
      let found: unknown[];
      try {
        found = await listAll(client, `projects/${pathEscape(project)}/repos`);
      } catch (error) {
        throw wrapError(`error listing repositories for ${project}`, error);
      }
      const result: ScmRepository[] = [];
      for (const item of found) {
        const url = cloneUrl(item, cloneProtocol);
        const organization = getString(item, 'project', 'key');
        const repository = getString(item, 'name');
        const branch = await defaultBranch(client, organization, repository);
        if (!branch) continue;
        const repositoryId = new GoInt('int', getNumber(item, 'id') ?? 0);
        result.push({ organization, repository, repositoryId, url, ...branch, labels: [] });
      }
      return result;
    },
    async listBranches(repository) {
      // The default branch is already known.
      if (!allBranches) return [repository];
      const { organization, repository: name } = repository;
      try {
        const branches = await listAll(client, `${repositoryPath(organization, name)}/branches`);
        return branches.map((item) => ({ ...repository, ...readBranch(item) }));
      } catch (error) {
        const context = `error listing branches for ${organization}/${name}`;
        throw wrapError(`${context}: ${context}`, error);
      }
    },
    async hasPath({ organization, repository, branch }, path) {
      const browse = `${repositoryPath(organization, repository)}/browse/${pathEscapeAll(path)}`;
      try {
        await get(client, browse, { limit: 100, at: branch, type: true });
        return true;
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return false;
        throw error;
      }
    },
  };
}

const readBranch = (branch: unknown): Pick<ScmRepository, 'branch' | 'sha'> => ({
  branch: getString(branch, 'displayId'),
  sha: getString(branch, 'latestCommit'),
});

/** The default branch; `undefined` when it does not exist, as in an empty repository. */
async function defaultBranch(client: ApiClient, project: string, repository: string) {
  try {
    const found = await get(client, `${repositoryPath(project, repository)}/branches/default`);
    return found === undefined ? undefined : readBranch(found);
  } catch (error) {
    if (isArgoError(error, 'NOT_FOUND')) return undefined;
    throw error;
  }
}

function cloneUrl(repository: unknown, protocol: string): string {
  if (protocol !== '' && protocol !== 'ssh' && protocol !== 'https')
    throw unknownProtocol('Bitbucket Server', protocol);
  const name = protocol === 'https' ? 'http' : 'ssh';
  const link = getArray(repository, 'links', 'clone').find((item) => getString(item, 'name') === name);
  return getString(link, 'href');
}

/** Lists the open pull requests of a Bitbucket Server repository. */
export const bitbucketServerPullRequests =
  ({ project, repo }: PullRequestGeneratorBitbucketServer, client: ApiClient): ListPullRequests =>
  async () => {
    try {
      return (await listAll(client, `${repositoryPath(project, repo)}/pull-requests`)).map(readPullRequest);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) throw error;
      throw wrapError(`error listing pull requests for ${project}/${repo}`, error);
    }
  };

const readPullRequest = (pull: unknown): PullRequest => ({
  number: getNumber(pull, 'id') ?? 0,
  title: getString(pull, 'title'),
  branch: getString(pull, 'fromRef', 'displayId'),
  targetBranch: getString(pull, 'toRef', 'displayId'),
  headSha: getString(pull, 'fromRef', 'latestCommit'),
  labels: [],
  author: getString(pull, 'author', 'user', 'name'),
});

function listAll(client: ApiClient, path: string): Promise<unknown[]> {
  return allPages<unknown, number>(async (start) => {
    const page = await get(client, path, { limit: 100, start });
    const isLast = getPath(page, 'isLastPage') !== false;
    return {
      items: getArray(page, 'values'),
      next: isLast ? undefined : (getNumber(page, 'nextPageStart') ?? 0),
    };
  });
}

/** The JSON value of an answer; `undefined` when the server answers without one. */
async function get(client: ApiClient, path: string, query: Query = {}): Promise<unknown> {
  const answer = await client.get(path, query);
  const { status, statusText, text } = answer;
  if (status === 204) return undefined;
  if (status < 300) return answerJson(answer, { isStream: true });
  const code = status === 404 ? 'NOT_FOUND' : status < 500 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  throw new ArgoError(code, `Status: ${statusText}, Body: ${text.slice(0, 1024)}${parseProblem(answer)}`);
}

/** What is wrong with an error that is not JSON. */
function parseProblem(answer: ScmAnswer): string {
  try {
    answerJson(answer);
    return '';
  } catch (error) {
    return ` ParseError: ${errorMessage(error)}`;
  }
}
