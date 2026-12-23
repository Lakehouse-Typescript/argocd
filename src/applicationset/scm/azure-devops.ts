/** Repositories and pull requests of Azure DevOps. */
import type { PullRequestGeneratorAzureDevOps, SCMProviderGeneratorAzureDevOps } from '../../api/types.ts';
import { ArgoError, type ArgoErrorCode, isArgoError, wrapError } from '../../errors.ts';
import { GoObject, type Value } from '../../gotemplate/values.ts';
import { getArray, getNumber, getPath, getString } from '../../json/index.ts';
import { type ApiClient, answerJson, pathEscape, type Query, type ScmAnswer } from './http.ts';
import {
  hasLabels,
  type ListPullRequests,
  type PullRequest,
  type ScmProvider,
  type ScmRepository,
} from './types.ts';

const DEFAULT_URL = 'https://dev.azure.com';

/** The URL of an organization. */
export const azureDevOpsUrl = (server: string | undefined, organization: string): string =>
  `${(server || DEFAULT_URL).replace(/\/$/, '')}/${organization}`;

/** Asks the server to answer requests without permission with an error, not with a page to sign in. */
export const AZURE_DEVOPS_HEADERS = { accept: 'application/json', 'x-tfs-fedauthredirect': 'Suppress' };

/** The id of a repository. The original does not hold it as a text, so only Go templates can print it. */
class RepositoryId extends GoObject {
  override readonly type = 'uuid.UUID';
  readonly #id: string;

  constructor(id: string) {
    super();
    this.#id = id;
  }

  override goString(): string {
    return this.#id;
  }

  override toJson(): Value {
    return this.#id;
  }

  override equals(other: GoObject): boolean {
    return other instanceof RepositoryId && other.#id === this.#id;
  }
}

/** Finds the repositories of an Azure DevOps project. */
export function azureDevOpsProvider(spec: SCMProviderGeneratorAzureDevOps, client: ApiClient): ScmProvider {
  const { organization, teamProject, allBranches } = spec;
  const repositories = `${pathEscape(teamProject)}/_apis/git/repositories`;
  return {
    async listRepositories() {
      const answer = await get(client, repositories, {});
      return getArray(answer, 'value').flatMap((item): ScmRepository[] => {
        const { name, defaultBranch: branch, remoteUrl: url, id } = item as Record<string, unknown>;
        // An empty repository has no default branch.
        if (!isText(name) || !isText(branch) || !isText(url) || !isText(id)) return [];
        const repositoryId = new RepositoryId(id.toLowerCase());
        return [{ organization, repository: name, repositoryId, url, branch, sha: '', labels: [] }];
      });
    },
    async listBranches(repository) {
      const { repository: name, branch } = repository;
      const path = `${repositories}/${pathEscape(name)}/stats/branches`;
      // The default branch comes as `refs/heads/main`, but branches are looked up by their short name.
      const shortName = branch.replace('refs/heads/', '');
      let branches: unknown[];
      try {
        branches = allBranches
          ? getArray(await get(client, path, {}, 'GitRepositoryNotFoundException'), 'value')
          : [await get(client, path, { name: shortName }, 'GitRepositoryNotFoundException')];
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return [];
        throw wrapError(
          allBranches
            ? `failed getting branches from repository ${name}, project ${teamProject}`
            : `could not get default branch ${shortName} (${branch}) from repository ${name}`,
          error,
        );
      }
      return branches.map((item) => {
        const found = getPath(item, 'name');
        const sha = getPath(item, 'commit', 'commitId');
        if (!isText(found) || !isText(sha))
          throw new ArgoError(
            'UNAVAILABLE',
            `invalid branch result after requesting branch ${branch} from repository ${name}`,
          );
        return { ...repository, branch: found, sha };
      });
    },
    async hasPath({ repositoryId, branch }, path) {
      const id = repositoryId instanceof RepositoryId ? repositoryId.goString() : '';
      try {
        await get(
          client,
          `${repositories}/${pathEscape(id)}/items`,
          { path, 'versionDescriptor.version': branch },
          'GitItemNotFoundException',
        );
        return true;
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return false;
        throw wrapError('failed to check for path existence in Azure DevOps', error);
      }
    },
  };
}

const isText = (value: unknown): value is string => typeof value === 'string';

/** Lists the active pull requests of an Azure DevOps repository. */
export const azureDevOpsPullRequests =
  (spec: PullRequestGeneratorAzureDevOps, client: ApiClient): ListPullRequests =>
  async () => {
    let answer: unknown;
    try {
      answer = await get(client, `${pathEscape(spec.project)}/_apis/git/pullrequests`, {});
    } catch (error) {
      if (error instanceof ArgoError && error.message.includes('The following project does not exist'))
        throw new ArgoError('NOT_FOUND', error.message, { cause: error });
      throw wrapError('failed to get pull requests by project', error);
    }
    return getArray(answer, 'value')
      .filter((pull) => getString(pull, 'repository', 'name') === spec.repo && isComplete(pull))
      .map(readPullRequest)
      .filter((pull) => hasLabels(spec.labels, pull.labels));
  };

const isComplete = (pull: unknown): boolean =>
  getNumber(pull, 'pullRequestId') !== undefined &&
  isText(getPath(pull, 'sourceRefName')) &&
  isText(getPath(pull, 'targetRefName')) &&
  isText(getPath(pull, 'lastMergeSourceCommit', 'commitId'));

const readPullRequest = (pull: unknown): PullRequest => ({
  number: getNumber(pull, 'pullRequestId') ?? 0,
  title: getString(pull, 'title'),
  branch: getString(pull, 'sourceRefName').replace('refs/heads/', ''),
  targetBranch: getString(pull, 'targetRefName').replace('refs/heads/', ''),
  headSha: getString(pull, 'lastMergeSourceCommit', 'commitId'),
  labels: getArray(pull, 'labels').map((label) => getString(label, 'name')),
  // The name of a user is an email address.
  author: getString(pull, 'createdBy', 'uniqueName').replace(/@.*/s, ''),
});

/** Sends a request. An error of the type `notFoundType` gets the code NOT_FOUND. */
async function get(client: ApiClient, path: string, query: Query, notFoundType?: string): Promise<unknown> {
  const answer = await client.get(path, query);
  if (answer.status >= 200 && answer.status <= 299) return answerJson(withoutMark(answer));
  throw describeError(withoutMark(answer), notFoundType);
}

const withoutMark = (answer: ScmAnswer): ScmAnswer => ({
  ...answer,
  text: answer.text.replace(/^\uFEFF/, ''),
});

function describeError(answer: ScmAnswer, notFoundType: string | undefined): ArgoError {
  const { status, statusText, headers, text } = answer;
  const code: ArgoErrorCode = status < 500 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  if (text === '') return new ArgoError(code, `Request returned status: ${statusText}`);
  if (headers['content-type']?.includes('text/plain')) return new ArgoError(code, text.slice(0, 1024));
  const body = answerJson(answer);
  const message =
    getString(body, 'message') ||
    getString(body, 'value', 'Message') ||
    `REST call returned status code ${status}`;
  const isNotFound = notFoundType !== undefined && getString(body, 'typeKey') === notFoundType;
  return new ArgoError(isNotFound ? 'NOT_FOUND' : code, message);
}
