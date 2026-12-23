/** What the services of all SCM providers have in common. */
import { ArgoError } from '../../errors.ts';
import type { Value } from '../../gotemplate/index.ts';

/** One branch of a repository. */
export interface ScmRepository {
  readonly organization: string;
  readonly repository: string;
  /** An integer or a text, with the type it has in the original. */
  readonly repositoryId: Value;
  /** For cloning. */
  readonly url: string;
  readonly branch: string;
  /** The commit of the branch; `''` as long as it is not known. */
  readonly sha: string;
  readonly labels: readonly string[];
}

/** Finds the repositories of an organization. */
export interface ScmProvider {
  /** All repositories with their default branch. */
  listRepositories(cloneProtocol: string): Promise<ScmRepository[]>;
  /** The branches to use of one of these repositories. */
  listBranches(repository: ScmRepository): Promise<ScmRepository[]>;
  /** True when the branch has this file or directory. */
  hasPath(repository: ScmRepository, path: string): Promise<boolean>;
}

/** An open pull request. */
export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly branch: string;
  readonly targetBranch: string;
  readonly headSha: string;
  readonly labels: readonly string[];
  readonly author: string;
}

/**
 * Lists the pull requests of a repository. Throws an error with the code NOT_FOUND when, and only when, there is no
 * such repository.
 */
export type ListPullRequests = () => Promise<PullRequest[]>;

/** The error for a clone protocol that a provider does not have. */
export const unknownProtocol = (provider: string, protocol: string): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', `unknown clone protocol for ${provider} ${protocol}`);

/** True when a pull request has all of the wanted labels. */
export const hasLabels = (wanted: readonly string[] | undefined, labels: readonly string[]): boolean =>
  (wanted ?? []).every((label) => labels.includes(label));
