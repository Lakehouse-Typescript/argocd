/** Repositories and pull requests of Bitbucket Cloud. */
import type { PullRequestGeneratorBitbucket, SCMProviderGeneratorBitbucket } from '../../api/types.ts';
import { ArgoError, isArgoError, wrapError } from '../../errors.ts';
import { getArray, getNumber, getPath, getString, isObject } from '../../json/index.ts';
import { type ApiClient, allPages, answerJson, pathEscape, pathEscapeAll, type Query } from './http.ts';
import {
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  type ScmRepository,
  unknownProtocol,
} from './types.ts';

/** The URL of the API. */
export const BITBUCKET_CLOUD_API = 'https://api.bitbucket.org/2.0';

/** Finds the repositories of a Bitbucket workspace. */
export function bitbucketCloudProvider(spec: SCMProviderGeneratorBitbucket, client: ApiClient): ScmProvider {
  const { owner, allBranches } = spec;
  const repositoryPath = (name: string): string => `repositories/${pathEscape(owner)}/${pathEscape(name)}`;
  return {
    async listRepositories(cloneProtocol) {
      if (owner === '')
        throw new ArgoError(
          'INVALID_ARGUMENT',
          `error listing repositories for ${owner}: owner / workspace name not passed in`,
        );
      let found: unknown[];
      try {
        found = await listAll((query = { role: 'member' }) =>
          get(client, `repositories/${pathEscape(owner)}`, query),
        );
      } catch (error) {
        throw wrapError(`error listing repositories for ${owner}`, error);
      }
      return found.map((item): ScmRepository => {
        const repository = getString(item, 'slug');
        return {
          organization: owner,
          repository,
          repositoryId: getString(item, 'uuid'),
          url: cloneUrl(item, repository, cloneProtocol || 'ssh'),
          branch: getString(item, 'mainbranch', 'name'),
          sha: '',
          labels: [],
        };
      });
    },
    async listBranches(repository) {
      const { organization, repository: name, branch } = repository;
      const branchPath = `${repositoryPath(name)}/refs/branches`;
      let branches: unknown[];
      try {
        // The original reads only the first page here.
        branches = allBranches
          ? getArray(await get(client, branchPath), 'values')
          : [await defaultBranch(client, branchPath, branch)];
      } catch (error) {
        throw wrapError(`error listing branches for ${organization}/${name}`, error);
      }
      return branches.map((item) => {
        const found = getString(item, 'name');
        const sha = getPath(item, 'target', 'hash');
        if (typeof sha !== 'string')
          throw new ArgoError(
            'UNAVAILABLE',
            `error getting SHA for branch for ${owner}/${name}/${found}: %!w(<nil>)`,
          );
        return { ...repository, branch: found, sha };
      });
    },
    async hasPath({ repository, sha }, path) {
      const url = `${repositoryPath(repository)}/src/${pathEscape(sha)}/${pathEscapeAll(path)}`;
      const answer = await client.get(url, { format: 'meta' });
      if (answer.status === 404) return false;
      if (answer.status === 200) return true;
      throw new ArgoError('UNAVAILABLE', answer.statusText);
    },
  };
}

function defaultBranch(client: ApiClient, path: string, branch: string): Promise<unknown> {
  if (branch === '') throw new ArgoError('INVALID_ARGUMENT', 'Error: Branch Name is empty');
  return get(client, `${path}/${pathEscapeAll(branch)}`);
}

function cloneUrl(repository: unknown, name: string, protocol: string): string {
  const fail = (reason: string): ArgoError =>
    new ArgoError('UNAVAILABLE', `error fetching clone url for repo ${name}: ${reason}`);
  const links = getPath(repository, 'links', 'clone');
  if (!Array.isArray(links)) throw fail('unknown type returned from repo links');
  for (const link of links) {
    if (!isObject(link)) throw fail('unknown type returned from clone link');
    if (link['name'] !== protocol) continue;
    const { href } = link;
    if (typeof href !== 'string') throw fail('could not find href for clone link');
    return href;
  }
  throw fail(unknownProtocol('Bitbucket cloud', protocol).message);
}

/** Lists the open pull requests of a Bitbucket Cloud repository. */
export const bitbucketCloudPullRequests =
  ({ owner, repo }: PullRequestGeneratorBitbucket, client: ApiClient): ListPullRequests =>
  async () => {
    const path = `repositories/${pathEscape(owner)}/${pathEscape(repo)}/pullrequests/`;
    const pulls = await listAll(async (query) => {
      try {
        return await get(client, path, query);
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) throw error;
        throw wrapError(`error listing pull requests for ${owner}/${repo}`, error);
      }
    });
    return pulls.map(readPullRequest);
  };

const readPullRequest = (pull: unknown): PullRequest => ({
  number: getNumber(pull, 'id') ?? 0,
  title: getString(pull, 'title'),
  branch: getString(pull, 'source', 'branch', 'name'),
  targetBranch: getString(pull, 'destination', 'branch', 'name'),
  headSha: getString(pull, 'source', 'commit', 'hash'),
  labels: [],
  author: getString(pull, 'author', 'nickname'),
});

function listAll(readPage: (query: Query | undefined) => Promise<unknown>): Promise<unknown[]> {
  return allPages<unknown, Query>(async (query) => {
    const page = await readPage(query);
    const items = getPath(page, 'values');
    if (!Array.isArray(items))
      throw new ArgoError('UNAVAILABLE', 'unknown type returned from response values');
    const next = getString(page, 'next');
    // Only the query is taken from the link, so that it cannot lead the credentials to another host.
    const isLast = next === '' || !URL.canParse(next);
    return {
      items,
      next: isLast ? undefined : Object.fromEntries(new URL(next).searchParams),
    };
  });
}

async function get(client: ApiClient, path: string, query: Query = {}): Promise<unknown> {
  const answer = await client.get(path, query);
  const { status, statusText } = answer;
  if ([200, 201, 202, 204].includes(status)) return answerJson(answer);
  const code = status === 404 ? 'NOT_FOUND' : status < 500 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  throw new ArgoError(code, statusText);
}
