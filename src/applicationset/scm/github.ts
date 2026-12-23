/** Repositories and pull requests of GitHub. */
import type { PullRequestGeneratorGithub, SCMProviderGeneratorGithub } from '../../api/types.ts';
import { ArgoError, wrapError } from '../../errors.ts';
import { goInt64 } from '../../gotemplate/index.ts';
import { parseUrl, UrlError } from '../../gotemplate/url.ts';
import { getArray, getNumber, getPath, getString, isObject, parseJson } from '../../json/index.ts';
import {
  type ApiClient,
  allPages,
  answerJson,
  isEmptyAnswer,
  pathEscape,
  pathEscapeAll,
  type ScmAnswer,
} from './http.ts';
import {
  hasLabels,
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  unknownProtocol,
} from './types.ts';

/** Headers of every request to GitHub. */
export const GITHUB_HEADERS = {
  accept: 'application/vnd.github.v3+json',
  'x-github-api-version': '2022-11-28',
};

const WITH_TOPICS = {
  accept: 'application/vnd.github.mercy-preview+json, application/vnd.github.nebula-preview+json',
};

/** The URL of the API that a server has: an enterprise server has it below `/api/v3`, unless its name says API. */
export function gitHubApiUrl(server: string | undefined): string {
  if (!server) return 'https://api.github.com/';
  let host: string;
  try {
    ({ host } = parseUrl(server));
  } catch (error) {
    if (!(error instanceof UrlError)) throw error;
    throw new ArgoError('INVALID_ARGUMENT', error.message, { cause: error });
  }
  const base = server.endsWith('/') ? server : `${server}/`;
  const isApi = base.endsWith('/api/v3/') || host.startsWith('api.') || host.includes('.api.');
  return isApi ? base : `${base}api/v3/`;
}

/** Finds repositories of a GitHub organization. */
export function gitHubProvider(spec: SCMProviderGeneratorGithub, client: ApiClient): ScmProvider {
  const { organization, allBranches, excludeArchivedRepos } = spec;
  return {
    async listRepositories(cloneProtocol) {
      const path = `orgs/${pathEscape(organization)}/repos`;
      let found: unknown[];
      try {
        found = await listAll(client, path, {}, WITH_TOPICS);
      } catch (error) {
        throw wrapError(`error listing repositories for ${organization}`, error);
      }
      return found
        .map((item) => ({ item, url: cloneUrl(item, cloneProtocol) }))
        .filter(({ item }) => !(excludeArchivedRepos && getPath(item, 'archived') === true))
        .map(({ item, url }) => ({
          organization: getString(item, 'owner', 'login'),
          repository: getString(item, 'name'),
          repositoryId: goInt64(getNumber(item, 'id') ?? 0),
          url,
          branch: getString(item, 'default_branch'),
          sha: '',
          labels: getArray(item, 'topics').map(String),
        }));
    },
    async listBranches(repository) {
      const { organization: owner, repository: name, branch } = repository;
      const path = `${repositoryPath(owner, name)}/branches`;
      try {
        const branches = allBranches
          ? await listAll(client, path, {})
          : await defaultBranch(client, `${path}/${pathEscape(branch)}`);
        return branches.map((item) => ({
          ...repository,
          branch: getString(item, 'name'),
          sha: getString(item, 'commit', 'sha'),
        }));
      } catch (error) {
        throw wrapError(`error listing branches for ${owner}/${name}`, error);
      }
    },
    async hasPath({ organization: owner, repository, branch }, path) {
      if (path.includes('..'))
        throw new ArgoError('INVALID_ARGUMENT', "path must not contain '..' due to auth vulnerability issue");
      const contents = `${repositoryPath(owner, repository)}/contents/${pathEscapeAll(path)}`;
      const answer = await client.get(contents, { ref: branch || undefined });
      if (answer.status === 404) return false;
      checkAnswer(answer);
      return true;
    },
  };
}

const repositoryPath = (owner: string, repository: string): string =>
  `repos/${pathEscape(owner)}/${pathEscape(repository)}`;

function cloneUrl(repository: unknown, protocol: string): string {
  if (protocol === '' || protocol === 'ssh') return getString(repository, 'ssh_url');
  if (protocol === 'https') return getString(repository, 'clone_url');
  throw unknownProtocol('GitHub', protocol);
}

/** The default branch; an empty repository has none. */
async function defaultBranch(client: ApiClient, path: string): Promise<unknown[]> {
  const answer = await client.get(path, {}, { maxRedirects: 0 });
  if (answer.status === 404) return [];
  if (answer.status !== 200)
    throw new ArgoError('UNAVAILABLE', `unexpected status code: ${answer.statusText}`);
  return [readJson(answer)];
}

/** Lists the open pull requests of a GitHub repository. */
export const gitHubPullRequests =
  ({ owner, repo, labels }: PullRequestGeneratorGithub, client: ApiClient): ListPullRequests =>
  async () => {
    let found: unknown[];
    try {
      found = await listAll(client, `${repositoryPath(owner, repo)}/pulls`, {});
    } catch (error) {
      if (error instanceof ArgoError && error.code === 'NOT_FOUND') throw error;
      throw wrapError(`error listing pull requests for ${owner}/${repo}`, error);
    }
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

function listAll(
  client: ApiClient,
  path: string,
  query: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = {},
): Promise<unknown[]> {
  return allPages<unknown, number>(async (page) => {
    const answer = await client.get(path, { ...query, per_page: 100, page }, { headers });
    checkAnswer(answer);
    const items = readJson(answer) ?? [];
    if (!Array.isArray(items)) throw new ArgoError('UNAVAILABLE', 'GitHub did not answer with a list');
    return { items, next: nextPage(answer.headers['link']) };
  });
}

/** The original takes an answer without content as one without results. */
const readJson = (answer: ScmAnswer): unknown =>
  isEmptyAnswer(answer) ? undefined : answerJson(answer, { isStream: true });

/** The number of the next page. Only the number is taken from the link, so that it cannot lead to another host. */
function nextPage(link: string | undefined): number | undefined {
  for (const entry of (link ?? '').split(',')) {
    const [target = '', ...attributes] = entry.split(';').map((part) => part.trim());
    if (!attributes.includes('rel="next"') || !target.startsWith('<') || !target.endsWith('>')) continue;
    const page = /[?&]page=([0-9]{1,9})(?:&|$)/.exec(target.slice(1, -1))?.[1];
    if (page !== undefined && Number(page) > 0) return Number(page);
  }
  return undefined;
}

/** Throws the error of a request that GitHub refused, NOT_FOUND for a status of 404. */
function checkAnswer({ method, url, status, headers, text }: ScmAnswer): void {
  if (status === 202) throw new ArgoError('UNAVAILABLE', 'job scheduled on GitHub side; try again later');
  if (status >= 200 && status <= 299) return;
  let body: unknown;
  try {
    body = parseJson(text);
  } catch {
    // The status has to do.
  }
  const message = `${method} ${url}: ${status} ${getString(body, 'message')}`;
  if (status === 403 && headers['x-ratelimit-remaining'] === '0') {
    const reset = Number(headers['x-ratelimit-reset'] ?? 0) * 1000;
    throw new ArgoError('UNAVAILABLE', `${message} ${formatReset(reset - Date.now())}`);
  }
  if (
    status === 403 &&
    /(?:#abuse-rate-limits|secondary-rate-limits)$/.test(getString(body, 'documentation_url'))
  )
    throw new ArgoError('UNAVAILABLE', message);
  const code = status === 404 ? 'NOT_FOUND' : status < 500 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  throw new ArgoError(code, `${message} [${getArray(body, 'errors').map(formatDetail).join(' ')}]`);
}

function formatDetail(detail: unknown): string {
  const { resource, field, code, message } = isObject(detail) ? detail : { message: detail };
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  return `{Resource:${text(resource)} Field:${text(field)} Code:${text(code)} Message:${text(message)}}`;
}

function formatReset(durationMs: number): string {
  const total = Math.trunc(0.5 + Math.abs(durationMs) / 1000);
  const minutes = Math.trunc(total / 60);
  const seconds = total % 60;
  const text = minutes > 0 ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
  return durationMs < 0 ? `[rate limit was reset ${text} ago]` : `[rate reset in ${text}]`;
}
