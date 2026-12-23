/** Projects and merge requests of GitLab. */
import type { PullRequestGeneratorGitLab, SCMProviderGeneratorGitlab } from '../../api/types.ts';
import { retry } from '../../async.ts';
import { ArgoError, isArgoError, wrapError } from '../../errors.ts';
import { GoInt, goInt64 } from '../../gotemplate/index.ts';
import { compareStrings, getArray, getNumber, getString, isObject, parseJson } from '../../json/index.ts';
import { type ApiClient, allPages, answerJson, pathEscape, type Query, type ScmAnswer } from './http.ts';
import {
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  type ScmRepository,
  unknownProtocol,
} from './types.ts';

/** The URL of the API that a server has. */
export function gitLabApiUrl(server: string | undefined): string {
  const base = server || 'https://gitlab.com';
  const withSlash = base.endsWith('/') ? base : `${base}/`;
  return withSlash.endsWith('api/v4/') ? withSlash : `${withSlash}api/v4/`;
}

/** Finds the projects of a GitLab group. */
export function gitLabProvider(spec: SCMProviderGeneratorGitlab, client: ApiClient): ScmProvider {
  const { group, allBranches, includeSubgroups, includeSharedProjects, includeArchivedRepos, topic } = spec;
  return {
    async listRepositories(cloneProtocol) {
      const query = {
        include_subgroups: includeSubgroups === true,
        with_shared: includeSharedProjects ?? true,
        topic: topic ?? '',
        // GitLab leaves archived projects out by default.
        archived: includeArchivedRepos ? true : undefined,
      };
      let projects: unknown[];
      try {
        projects = await listAll(client, `groups/${segment(group)}/projects`, query, 'x-total-pages');
      } catch (error) {
        throw wrapError(`error listing projects for ${group}`, error);
      }
      return projects.map((project) => readProject(project, cloneProtocol));
    },
    async listBranches(repository) {
      const { organization, repository: name, branch } = repository;
      const path = `projects/${idOf(repository)}/repository/branches`;
      try {
        const branches = allBranches
          ? await listAll(client, path, {})
          : [answerJson(await get(client, `${path}/${segment(branch)}`), STREAM)];
        return branches.map((item) => ({
          ...repository,
          branch: getString(item, 'name'),
          sha: getString(item, 'commit', 'id'),
        }));
      } catch (error) {
        // An empty repository has no default branch.
        if (isArgoError(error, 'NOT_FOUND')) return [];
        throw wrapError(`error listing branches for ${organization}/${name}`, error);
      }
    },
    async hasPath(repository, path) {
      const { organization, repository: name, branch: ref } = repository;
      let id: number | undefined;
      try {
        const answer = await get(client, `projects/${segment(`${organization}/${name}`)}`);
        id = getNumber(answerJson(answer, STREAM), 'id');
      } catch (error) {
        throw wrapError('error getting Project Info', error);
      }
      const files = `projects/${id ?? 0}/repository`;
      // Files and directories are looked up in different ways.
      return (
        (await exists(client, `${files}/files/${segment(path)}`, { ref })) ||
        (await exists(client, `${files}/tree`, { path, ref }))
      );
    },
  };
}

/** GitLab also needs dots escaped. */
const segment = (text: string): string => pathEscape(text).replaceAll('.', '%2E');

const STREAM = { isStream: true };

const idOf = ({ repositoryId: id }: ScmRepository): string => String(id instanceof GoInt ? id.value : id);

function readProject(project: unknown, protocol: string): ScmRepository {
  const topics = getArray(project, 'topics');
  // Before GitLab 14.5 topics were called tags.
  const labels = topics.length > 0 ? topics : getArray(project, 'tag_list');
  return {
    organization: getString(project, 'namespace', 'full_path'),
    repository: getString(project, 'path'),
    repositoryId: goInt64(getNumber(project, 'id') ?? 0),
    url: cloneUrl(project, protocol),
    branch: getString(project, 'default_branch'),
    sha: '',
    labels: labels.map(String),
  };
}

function cloneUrl(project: unknown, protocol: string): string {
  if (protocol === '' || protocol === 'ssh') return getString(project, 'ssh_url_to_repo');
  if (protocol === 'https') return getString(project, 'http_url_to_repo');
  throw unknownProtocol('Gitlab', protocol);
}

/** Lists the merge requests of a GitLab project. */
export const gitLabPullRequests =
  ({ project, labels, pullRequestState }: PullRequestGeneratorGitLab, client: ApiClient): ListPullRequests =>
  async () => {
    const query = { labels: labels?.join(',') || undefined, state: pullRequestState || undefined };
    try {
      const found = await listAll(client, `projects/${segment(project)}/merge_requests`, query);
      return found.map(readMergeRequest);
    } catch (error) {
      if (isArgoError(error, 'NOT_FOUND')) throw error;
      throw wrapError(`error listing merge requests for project '${project}'`, error);
    }
  };

const readMergeRequest = (request: unknown): PullRequest => ({
  number: getNumber(request, 'iid') ?? 0,
  title: getString(request, 'title'),
  branch: getString(request, 'source_branch'),
  targetBranch: getString(request, 'target_branch'),
  headSha: getString(request, 'sha'),
  labels: getArray(request, 'labels').map((label) =>
    isObject(label) ? getString(label, 'name') : String(label),
  ),
  author: getString(request, 'author', 'username'),
});

/** Reads all pages. With `totalHeader` the number of pages decides about the end, as in the original. */
function listAll(
  client: ApiClient,
  path: string,
  query: Query,
  totalHeader?: 'x-total-pages',
): Promise<unknown[]> {
  return allPages<unknown, number>(async (page) => {
    const answer = await get(client, path, { ...query, per_page: 100, page });
    const items = answerJson(answer, STREAM) ?? [];
    if (!Array.isArray(items)) throw new ArgoError('UNAVAILABLE', 'GitLab did not answer with a list');
    const number = (name: string): number => Number.parseInt(answer.headers[name] ?? '', 10) || 0;
    const isLast = totalHeader !== undefined && number('x-page') >= number(totalHeader);
    return { items, next: isLast ? undefined : number('x-next-page') || undefined };
  });
}

async function exists(client: ApiClient, path: string, query: Query): Promise<boolean> {
  try {
    await get(client, path, query);
    return true;
  } catch (error) {
    if (isArgoError(error, 'NOT_FOUND')) return false;
    throw error;
  }
}

/** Sends a request, again when GitLab is overloaded or out of order. */
const get = (client: ApiClient, path: string, query: Query = {}): Promise<ScmAnswer> =>
  retry(async () => checkAnswer(await client.get(path, query)), {
    attempts: 6,
    delayMs: 800,
    factor: 1.5,
    // A wrong certificate or host name does not go away.
    isRetryable: (error) => isArgoError(error, 'UNAVAILABLE') && !/x509: |no such host$/.test(error.message),
    signal: client.signal,
  });

function checkAnswer(answer: ScmAnswer): ScmAnswer {
  const { method, url, status, text } = answer;
  if ([200, 201, 202, 204, 304].includes(status)) return answer;
  if (status === 404) throw new ArgoError('NOT_FOUND', '404 Not Found');
  let message = '';
  if (text.trim() !== '') {
    try {
      message = ` ${describe(parseJson(text))}`;
    } catch {
      message = ` failed to parse unknown error format: ${text.slice(0, 1024)}`;
    }
  }
  const isTemporary = status === 429 || (status >= 500 && status !== 501);
  const code = isTemporary ? 'UNAVAILABLE' : status === 501 ? 'UNIMPLEMENTED' : 'PERMISSION_DENIED';
  throw new ArgoError(code, `${method} ${url.replace(/\?.*/, '')}: ${status}${message}`);
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return `[${value.map(describe).join(', ')}]`;
  if (isObject(value))
    return Object.entries(value)
      .map(([key, item]) => `{${key}: ${describe(item)}}`)
      .sort(compareStrings)
      .join(', ');
  const type = typeof value === 'boolean' ? 'bool' : value === null ? '<nil>' : 'float64';
  return `failed to parse unexpected error type: ${type}`;
}
