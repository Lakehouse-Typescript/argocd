/** Repositories of AWS CodeCommit. */
import type { SCMProviderGeneratorAWSCodeCommit, TagFilter } from '../../api/types.ts';
import { ArgoError, isArgoError, withContext } from '../../errors.ts';
import { getArray, getString } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import type { AwsClient, AwsService } from './aws.ts';
import { allPages } from './http.ts';
import { type ScmProvider, type ScmRepository, unknownProtocol } from './types.ts';

const CODE_COMMIT: AwsService = {
  name: 'codecommit',
  label: 'CodeCommit',
  target: 'CodeCommit_20150413',
};
const TAGGING: AwsService = {
  name: 'tagging',
  label: 'Resource Groups Tagging API',
  target: 'ResourceGroupsTaggingAPI_20170126',
};

/** Finds the CodeCommit repositories of an account. The commits of branches are not looked up. */
export function codeCommitProvider(
  { tagFilters = [], allBranches }: SCMProviderGeneratorAWSCodeCommit,
  client: Pick<AwsClient, 'call'>,
  logger: Logger,
): ScmProvider {
  const readRepository = async (repositoryName: string): Promise<unknown> => {
    const answer = await client.call(CODE_COMMIT, 'GetRepository', { repositoryName });
    return (answer as { repositoryMetadata?: unknown } | undefined)?.repositoryMetadata;
  };
  return {
    async listRepositories(cloneProtocol) {
      const names = await withContext(
        'failed to list codecommit repository',
        listNames(client, tagFilters, logger),
      );
      const result: ScmRepository[] = [];
      for (const name of names) {
        const details = await withContext('failed to get codecommit repository', readRepository(name));
        const branch = getString(details, 'defaultBranch');
        if (branch === '') {
          logger.warn(`repository ${name} does not have default branch, skipped`);
          continue;
        }
        result.push({
          organization: getString(details, 'accountId'),
          repository: getString(details, 'repositoryName'),
          repositoryId: getString(details, 'repositoryId'),
          url: cloneUrl(details, cloneProtocol),
          branch,
          sha: '',
          labels: [],
        });
      }
      return result;
    },
    async listBranches(repository) {
      const { repository: repositoryName } = repository;
      // The default branch is already known.
      if (!allBranches) return [repository];
      const branches = await allPages<unknown, string>(async (nextToken) => {
        const answer = await client.call(CODE_COMMIT, 'ListBranches', { repositoryName, nextToken });
        return { items: getArray(answer, 'branches'), next: getString(answer, 'nextToken') || undefined };
      });
      return branches.map((branch) => ({ ...repository, branch: String(branch) }));
    },
    async hasPath({ repository: repositoryName, branch: commitSpecifier }, path) {
      const segments = absolutePath(path);
      const name = segments.pop();
      if (name === undefined) return true;
      // The parent has files, links, folders and submodules alike, and nothing is downloaded.
      const input = { commitSpecifier, folderPath: `/${segments.join('/')}`, repositoryName };
      let folder: unknown;
      try {
        folder = await client.call(CODE_COMMIT, 'GetFolder', input, NOT_FOUND);
      } catch (error) {
        if (isArgoError(error, 'NOT_FOUND')) return false;
        throw error;
      }
      return ['subModules', 'subFolders', 'files', 'symbolicLinks']
        .flatMap((kind) => getArray(folder, kind))
        .some((entry) => getString(entry, 'relativePath') === name);
    },
  };
}

const NOT_FOUND = [
  'RepositoryDoesNotExistException',
  'CommitDoesNotExistException',
  'FolderDoesNotExistException',
];

/** The segments of a path from the root, without `.` and `..`. */
function absolutePath(path: string): string[] {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return segments;
}

/** Without filters all repositories, otherwise those with matching tags. */
function listNames(
  client: Pick<AwsClient, 'call'>,
  tagFilters: readonly TagFilter[],
  logger: Logger,
): Promise<string[]> {
  if (tagFilters.length === 0)
    return allPages<string, string>(async (nextToken) => {
      const answer = await client.call(CODE_COMMIT, 'ListRepositories', { nextToken });
      return {
        items: getArray(answer, 'repositories').map((item) => getString(item, 'repositoryName')),
        next: getString(answer, 'nextToken') || undefined,
      };
    });
  const TagFilters = groupFilters(tagFilters);
  return allPages<string, string>(async (PaginationToken) => {
    const answer = await client.call(TAGGING, 'GetResources', {
      PaginationToken,
      ResourceTypeFilters: ['codecommit:repository'],
      TagFilters,
    });
    const names = getArray(answer, 'ResourceTagMappingList').flatMap((item) => {
      const arn = getString(item, 'ResourceARN');
      // arn:aws:codecommit:region:account-id:repository-name
      const name = /^arn:(?:[^:]*:){4}(.*)$/s.exec(arn)?.[1];
      if (name === undefined) logger.warn(`discovered codecommit repoArn ${arn} cannot be parsed`);
      return name === undefined ? [] : [name];
    });
    return { items: names, next: getString(answer, 'PaginationToken') || undefined };
  });
}

/** One filter for each key: a repository needs all of the keys, with one of the values. */
function groupFilters(filters: readonly TagFilter[]): { Key: string; Values?: string[] }[] {
  const values = new Map<string, string[]>();
  for (const { key, value } of filters)
    values.set(key, [...(values.get(key) ?? []), ...(value ? [value] : [])]);
  return [...values].map(([Key, Values]) => ({ Key, ...(Values.length > 0 && { Values }) }));
}

const HTTPS = 'https://git-codecommit.';
const HTTPS_FIPS = 'https://git-codecommit-fips.';

function cloneUrl(details: unknown, protocol: string): string {
  if (protocol === '' || protocol === 'ssh') return getString(details, 'cloneUrlSsh');
  const url = getString(details, 'cloneUrlHttp');
  if (protocol === 'https' || (protocol === 'https-fips' && url.startsWith(HTTPS_FIPS))) return url;
  if (protocol !== 'https-fips') throw unknownProtocol('codecommit', protocol);
  if (!url.startsWith(HTTPS))
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `https-fips is provided but repoUrl can't be transformed to FIPS endpoint: the provided https endpoint isn't recognized, cannot be transformed to FIPS endpoint: ${url}`,
    );
  return HTTPS_FIPS + url.slice(HTTPS.length);
}
