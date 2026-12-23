/** One set of parameters for each open pull request of a repository. */
import type { PullRequestGenerator, PullRequestGeneratorGithub } from '../../api/types.ts';
import { ArgoError, isArgoError, withContext, wrapError } from '../../errors.ts';
import { stringSlice } from '../../gotemplate/index.ts';
import type { Params } from '../params.ts';
import { azureDevOpsPullRequests } from '../scm/azure-devops.ts';
import { bitbucketCloudPullRequests } from '../scm/bitbucket-cloud.ts';
import { bitbucketServerPullRequests } from '../scm/bitbucket-server.ts';
import { ScmClients } from '../scm/clients.ts';
import { selectPullRequests } from '../scm/filters.ts';
import { giteaPullRequests } from '../scm/gitea.ts';
import { gitHubPullRequests } from '../scm/github.ts';
import { gitLabPullRequests } from '../scm/gitlab.ts';
import type { ApiClient } from '../scm/http.ts';
import type { ListPullRequests, PullRequest } from '../scm/types.ts';
import { branchSlug } from '../slug.ts';
import { addValues, type GeneratorContext, type GeneratorType, SLOW_REQUEUE_MS } from './types.ts';

/** The pull request generator. */
export const pullRequestGenerator: GeneratorType<PullRequestGenerator> = {
  async generate(spec, context) {
    const list = await withContext(
      'failed to select pull request service provider',
      findService(spec, context),
    );
    let pulls: PullRequest[];
    try {
      pulls = await selectPullRequests(list, spec.filters ?? []);
    } catch (error) {
      if (!spec.continueOnRepoNotFoundError || !isArgoError(error, 'NOT_FOUND'))
        throw wrapError('error listing repos', error);
      const { message } = error;
      context.logger.warn('Skipping params generation for this repository since it was not found.', {
        error: message,
      });
      return [];
    }
    return pulls.map((pull) => {
      const params: Params = {
        number: String(pull.number),
        title: pull.title,
        branch: pull.branch,
        branch_slug: branchSlug(pull.branch),
        target_branch: pull.targetBranch,
        target_branch_slug: branchSlug(pull.targetBranch),
        head_sha: pull.headSha,
        head_short_sha: pull.headSha.slice(0, 8),
        head_short_sha_7: pull.headSha.slice(0, 7),
        author: pull.author,
        ...(context.appSet.spec.goTemplate && { labels: stringSlice(pull.labels) }),
      };
      try {
        return addValues(params, spec.values, context);
      } catch (error) {
        throw wrapError('failed to append templated values', error);
      }
    });
  },
  requeueAfterMs: () => SLOW_REQUEUE_MS,
};

async function findService(spec: PullRequestGenerator, context: GeneratorContext): Promise<ListPullRequests> {
  const { github, gitlab, gitea, bitbucketServer, bitbucket, azuredevops } = spec;
  const clients = new ScmClients(context);
  clients.checkAllowed((github ?? gitlab ?? gitea ?? bitbucketServer ?? bitbucket ?? azuredevops)?.api);
  if (github) return gitHubPullRequests(github, await gitHubClient(github, clients));
  if (gitlab) {
    const token = await clients.token(gitlab.tokenRef, 'error fetching Secret token');
    return gitLabPullRequests(gitlab, await clients.gitLab(gitlab.api, token, gitlab));
  }
  if (gitea) {
    const token = await clients.token(gitea.tokenRef, 'error fetching Secret token');
    return giteaPullRequests(gitea, clients.gitea(gitea.api, token, gitea.insecure));
  }
  if (bitbucketServer) {
    const client = await clients.bitbucketServer(bitbucketServer.api, bitbucketServer, bitbucketServer);
    return bitbucketServerPullRequests(bitbucketServer, client);
  }
  if (bitbucket) {
    const authorization = await clients.bitbucketAuthorization(bitbucket);
    return bitbucketCloudPullRequests(bitbucket, clients.bitbucketCloud(bitbucket.api, authorization));
  }
  if (azuredevops) {
    const { tokenRef, api, organization } = azuredevops;
    const token = await clients.token(tokenRef, 'error fetching Secret token');
    return azureDevOpsPullRequests(azuredevops, clients.azureDevOps(api, organization, token));
  }
  throw new ArgoError('INVALID_ARGUMENT', 'no Pull Request provider implementation configured');
}

async function gitHubClient(spec: PullRequestGeneratorGithub, clients: ScmClients): Promise<ApiClient> {
  const { api, owner, appSecretName, tokenRef } = spec;
  if (appSecretName) return clients.gitHubApp(api, owner, appSecretName, 'error getting GitHub App secret');
  return clients.gitHub(api, await clients.token(tokenRef, 'error fetching Secret token'));
}
