/** Filters for the repositories and pull requests that a provider lists. */
import type { PullRequestGeneratorFilter, SCMProviderGeneratorFilter } from '../../api/types.ts';
import { wrapError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { compileRegexp, type TextTest } from '../regexp.ts';
import type { ListPullRequests, PullRequest, ScmProvider, ScmRepository } from './types.ts';

/** Compiles the expressions of a filter that are set. */
function compile<K extends string>(
  filter: { readonly [Name in NoInfer<K>]?: string },
  names: Readonly<Record<K, string>>,
): { [Name in K]?: TextTest } {
  const result: { [Name in K]?: TextTest } = {};
  for (const name of Object.keys(names) as K[]) {
    const pattern = filter[name];
    if (pattern === undefined) continue;
    try {
      result[name] = compileRegexp(pattern);
    } catch (error) {
      throw wrapError(`error compiling ${names[name]} regexp ${quote(pattern)}`, error);
    }
  }
  return result;
}

const isMatch = (test: TextTest | undefined, text: string): boolean => test?.(text) ?? true;

/** Pull requests that match at least one of the filters, or all when there are none. */
export async function selectPullRequests(
  list: ListPullRequests,
  filters: readonly PullRequestGeneratorFilter[],
): Promise<PullRequest[]> {
  const compiled = filters.map((filter) =>
    compile(filter, {
      branchMatch: 'BranchMatch',
      targetBranchMatch: 'TargetBranchMatch',
      titleMatch: 'TitleMatch',
    }),
  );
  const found = await list();
  if (compiled.length === 0) return found;
  return found.filter(({ branch, targetBranch, title }) =>
    compiled.some(
      ({ branchMatch, targetBranchMatch, titleMatch }) =>
        isMatch(branchMatch, branch) &&
        isMatch(targetBranchMatch, targetBranch) &&
        isMatch(titleMatch, title),
    ),
  );
}

type RepositoryTest = (repository: ScmRepository) => Promise<boolean>;

interface RepositoryFilter {
  /** Branches are looked up only for repositories that pass the filters of the kind `repository`. */
  readonly kind: 'repository' | 'branch';
  readonly test: RepositoryTest;
}

/**
 * Branches of repositories that match at least one of the filters. A filter that has only `repositoryMatch` and
 * `labelMatch` decides about repositories, all others about branches.
 */
export async function selectRepositories(
  provider: ScmProvider,
  filters: readonly SCMProviderGeneratorFilter[],
  cloneProtocol: string,
): Promise<readonly ScmRepository[]> {
  const compiled = filters.flatMap((filter) => repositoryFilter(filter, provider));
  const tests = (kind: RepositoryFilter['kind']): RepositoryTest[] =>
    compiled.filter((filter) => filter.kind === kind).map(({ test }) => test);
  const all = await provider.listRepositories(cloneProtocol);
  const branches: ScmRepository[] = [];
  for (const repository of await matching(all, tests('repository')))
    branches.push(...(await provider.listBranches(repository)));
  return matching(branches, tests('branch'));
}

/** Entries that pass at least one of the tests, or all when there are none. */
async function matching(
  repositories: readonly ScmRepository[],
  tests: readonly RepositoryTest[],
): Promise<readonly ScmRepository[]> {
  if (tests.length === 0) return repositories;
  const result: ScmRepository[] = [];
  for (const repository of repositories) {
    for (const test of tests) {
      if (!(await test(repository))) continue;
      result.push(repository);
      break;
    }
  }
  return result;
}

/** An empty filter has no effect. */
function repositoryFilter(filter: SCMProviderGeneratorFilter, provider: ScmProvider): RepositoryFilter[] {
  const { pathsExist, pathsDoNotExist } = filter;
  const { repositoryMatch, labelMatch, branchMatch } = compile(filter, {
    repositoryMatch: 'RepositoryMatch',
    labelMatch: 'LabelMatch',
    branchMatch: 'BranchMatch',
  });
  const isForBranch = pathsExist !== undefined || pathsDoNotExist !== undefined || branchMatch !== undefined;
  if (!isForBranch && !repositoryMatch && !labelMatch) return [];
  const test = async (repository: ScmRepository): Promise<boolean> => {
    if (!isMatch(repositoryMatch, repository.repository) || !isMatch(branchMatch, repository.branch))
      return false;
    if (labelMatch && !repository.labels.some(labelMatch)) return false;
    const hasPath = (path: string): Promise<boolean> =>
      provider.hasPath(repository, path.replace(/\/+$/, ''));
    for (const path of pathsExist ?? []) if (!(await hasPath(path))) return false;
    for (const path of pathsDoNotExist ?? []) if (await hasPath(path)) return false;
    return true;
  };
  return [{ kind: isForBranch ? 'branch' : 'repository', test }];
}
