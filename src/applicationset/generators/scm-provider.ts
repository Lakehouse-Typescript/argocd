/** One set of parameters for each branch of the repositories that an SCM provider lists. */
import type { SCMProviderGenerator, SCMProviderGeneratorGithub } from '../../api/types.ts';
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { basicAuth } from '../../git/http.ts';
import { sanitizeName } from '../../gotemplate/index.ts';
import type { Params } from '../params.ts';
import { AwsClient } from '../scm/aws.ts';
import { codeCommitProvider } from '../scm/aws-codecommit.ts';
import { azureDevOpsProvider } from '../scm/azure-devops.ts';
import { bitbucketCloudProvider } from '../scm/bitbucket-cloud.ts';
import { bitbucketServerProvider } from '../scm/bitbucket-server.ts';
import { ScmClients } from '../scm/clients.ts';
import { selectRepositories } from '../scm/filters.ts';
import { giteaProvider } from '../scm/gitea.ts';
import { gitHubProvider } from '../scm/github.ts';
import { gitLabProvider } from '../scm/gitlab.ts';
import type { ApiClient } from '../scm/http.ts';
import type { ScmProvider } from '../scm/types.ts';
import { addValues, type GeneratorContext, type GeneratorType, SLOW_REQUEUE_MS } from './types.ts';

/** The SCM provider generator. */
export const scmProviderGenerator: GeneratorType<SCMProviderGenerator> = {
  async generate(spec, context) {
    const provider = await findProvider(spec, context);
    const { filters = [], cloneProtocol = '', values } = spec;
    let repositories: Awaited<ReturnType<typeof selectRepositories>>;
    try {
      repositories = await selectRepositories(provider, filters, cloneProtocol);
    } catch (error) {
      throw wrapError('error listing repos', error);
    }
    return repositories.map((repository) => {
      const { branch, sha } = repository;
      const params: Params = {
        organization: repository.organization,
        repository: repository.repository,
        repository_id: repository.repositoryId,
        url: repository.url,
        branch,
        sha,
        short_sha: sha.slice(0, 8),
        short_sha_7: sha.slice(0, 7),
        labels: repository.labels.join(','),
        branchNormalized: sanitizeName(branch),
      };
      try {
        return addValues(params, values, context);
      } catch (error) {
        throw wrapError('failed to append templated values', error);
      }
    });
  },
  requeueAfterMs: () => SLOW_REQUEUE_MS,
};

async function findProvider(spec: SCMProviderGenerator, context: GeneratorContext): Promise<ScmProvider> {
  const { github, gitlab, gitea, bitbucketServer, azureDevOps, bitbucket, awsCodeCommit } = spec;
  const clients = new ScmClients(context);
  clients.checkAllowed((github ?? gitlab ?? gitea ?? bitbucketServer ?? azureDevOps)?.api);
  if (github) return gitHubProvider(github, await withContext('scm provider', gitHubClient(github, clients)));
  if (gitlab) {
    const token = await clients.token(gitlab.tokenRef, 'error fetching Gitlab token');
    return gitLabProvider(gitlab, await clients.gitLab(gitlab.api, token, gitlab));
  }
  if (gitea) {
    const token = await clients.token(gitea.tokenRef, 'error fetching Gitea token');
    return giteaProvider(gitea, clients.gitea(gitea.api, token, gitea.insecure));
  }
  if (bitbucketServer)
    return bitbucketServerProvider(
      bitbucketServer,
      await clients.bitbucketServer(bitbucketServer.api, bitbucketServer, bitbucketServer),
    );
  if (azureDevOps) {
    const { accessTokenRef, api, organization } = azureDevOps;
    const token = await clients.token(accessTokenRef, 'error fetching Azure Devops access token');
    if (token === '')
      throw new ArgoError(
        'INVALID_ARGUMENT',
        'error initializing Azure Devops service: no access token provided',
      );
    return azureDevOpsProvider(azureDevOps, clients.azureDevOps(api, organization, token));
  }
  if (bitbucket) {
    const { user, appPasswordRef } = bitbucket;
    const password = await clients.token(appPasswordRef, 'error fetching Bitbucket cloud appPassword');
    const api = context.scm.env['BITBUCKET_API_BASE_URL'];
    return bitbucketCloudProvider(bitbucket, clients.bitbucketCloud(api, basicAuth(user, password)));
  }
  if (awsCodeCommit) {
    const { region, role } = awsCodeCommit;
    const client = new AwsClient({ region, role, env: context.scm.env, signal: context.signal });
    return codeCommitProvider(awsCodeCommit, client, context.logger);
  }
  throw new ArgoError('INVALID_ARGUMENT', 'no SCM provider implementation configured');
}

async function gitHubClient(spec: SCMProviderGeneratorGithub, clients: ScmClients): Promise<ApiClient> {
  const { api, organization, appSecretName, tokenRef } = spec;
  if (appSecretName)
    return clients.gitHubApp(api, organization, appSecretName, 'error fetching Github app secret');
  return clients.gitHub(api, await clients.token(tokenRef, 'error fetching Github token'));
}
