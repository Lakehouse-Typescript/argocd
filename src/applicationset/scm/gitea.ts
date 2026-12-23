/** Repositories and pull requests of Gitea. */
import type { PullRequestGeneratorGitea, SCMProviderGeneratorGitea } from '../../api/types.ts';
import { ArgoError, isArgoError, wrapError } from '../../errors.ts';
import { GoInt } from '../../gotemplate/index.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { getArray, getNumber, getPath, getString, isObject, own, parseJson } from '../../json/index.ts';
import { printParam } from '../params.ts';
import { type ApiClient, answerJson, pathEscape, pathEscapeAll, type Query } from './http.ts';
import {
  hasLabels,
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  unknownProtocol,
} from './types.ts';

/** The URL of the API that a server has. */
export const giteaApiUrl = (server: string): string => `${server.replace(/\/$/, '')}/api/v1/`;

/** The original asks for the first page only, in the size that the server uses by default. */
const FIRST_PAGE = { limit: 0, page: 1 };

/** Finds the repositories of a Gitea organization. */
export function giteaProvider(spec: SCMProviderGeneratorGitea, client: ApiClient): ScmProvider {
  const { owner, allBranches, excludeArchivedRepos } = spec;
  return {
    async listRepositories(cloneProtocol) {
      const found = await list(client, `orgs/${segments(owner)}/repos`, FIRST_PAGE);
      const result = [];
      for (const item of found) {
        const url = cloneUrl(item, cloneProtocol);
        const repository = getString(item, 'name');
        if (excludeArchivedRepos && getPath(item, 'archived') === true) continue;
        const labels = await list(client, `repos/${segments(owner, repository)}/labels`, FIRST_PAGE);
        result.push({
          organization: owner,
          repository,
          repositoryId: new GoInt('int', getNumber(item, 'id') ?? 0),
          url,
          branch: getString(item, 'default_branch'),
          sha: '',
          labels: labels.map((label) => getString(label, 'name')),
        });
      }
      return result;
    },
    async listBranches(repository) {
      const { repository: name, branch } = repository;
      const path = `repos/${segments(owner, name)}/branches`;
      if (allBranches) {
        const branches = await list(client, path, FIRST_PAGE);
        return branches.map((item) => ({
          ...repository,
          branch: getString(item, 'name'),
          sha: getString(item, 'commit', 'id'),
        }));
      }
      try {
        const found = await get(client, `${path}/${segments(branch)}`);
        return [{ ...repository, sha: getString(found, 'commit', 'id') }];
      } catch (error) {
        if (!isArgoError(error, 'NOT_FOUND')) throw error;
        const what = `default branch ${quote(branch)} for repo ${quote(name)}`;
        throw wrapError(`got 404 while getting ${what} - check your repo config`, error);
      }
    },
    async hasPath({ organization, repository, branch: ref }, path) {
      const contents = `repos/${segments(organization, repository)}/contents/${pathEscapeAll(path.replace(/^\//, ''))}`;
      try {
        await get(client, contents, { ref });
        return true;
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return false;
        throw error;
      }
    },
  };
}

function cloneUrl(repository: unknown, protocol: string): string {
  if (protocol === '' || protocol === 'ssh') return getString(repository, 'ssh_url');
  if (protocol === 'https') return getString(repository, 'html_url');
  throw unknownProtocol('GitHub', protocol);
}

/** Lists the open pull requests of a Gitea repository. */
export const giteaPullRequests =
  ({ owner, repo, labels }: PullRequestGeneratorGitea, client: ApiClient): ListPullRequests =>
  async () => {
    const found = await list(client, `repos/${segments(owner, repo)}/pulls`, {
      ...FIRST_PAGE,
      state: 'open',
    });
    return found.map(readPullRequest).filter((pull) => hasLabels(labels, pull.labels));
  };

const readPullRequest = (pull: unknown): PullRequest => ({
  number: getNumber(pull, 'number') ?? 0,
  title: getString(pull, 'title'),
  branch: getString(pull, 'head', 'ref'),
  targetBranch: getString(pull, 'base', 'ref'),
  headSha: getString(pull, 'head', 'sha'),
  labels: getArray(pull, 'labels').map((label) => getString(label, 'name')),
  author: getString(pull, 'user', 'login'),
});

/** Escapes the segments of a path. An empty one would lead to another part of the API. */
function segments(...names: string[]): string {
  const empty = names.indexOf('');
  if (empty >= 0) throw new ArgoError('INVALID_ARGUMENT', `path segment [${empty}] is empty`);
  return names.map(pathEscape).join('/');
}

async function list(client: ApiClient, path: string, query: Query): Promise<unknown[]> {
  const items = (await get(client, path, query)) ?? [];
  if (!Array.isArray(items)) throw new ArgoError('UNAVAILABLE', 'Gitea did not answer with a list');
  return items;
}

async function get(client: ApiClient, path: string, query: Query = {}): Promise<unknown> {
  const answer = await client.get(path, query);
  const { method, url, status, statusText, text } = answer;
  if (status >= 200 && status <= 299) return answerJson(answer);
  const code = status === 404 ? 'NOT_FOUND' : status < 500 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  const shown = text.slice(0, 1024);
  let body: unknown;
  try {
    body = parseJson(text);
  } catch {
    // Handled below, like JSON of another kind.
  }
  if (!isObject(body)) {
    const request = `Request: '${decodeURI(new URL(url).pathname)}' with '${method}' method and '${shown}' body`;
    throw new ArgoError(code, `unknown API error: ${status}\n${request}`);
  }
  const message = own(body, 'message');
  throw new ArgoError(code, message === undefined ? `${statusText}: ${shown}` : printParam(message));
}
