/** Groups applications whose manifests go into the same commit. */
import type { SourceHydrator } from '../api/types.ts';
import { hydrateToSourceOf } from '../application/index.ts';
import { normalizeGitUrlAllowInvalid, sanitizeRepoUrl } from '../git/url.ts';
import type { LogFields } from '../log.ts';

/** The key of the group: equal for applications with the same dry source, and the same branch to write to. */
export function hydrationKey(hydrator: SourceHydrator): string {
  const { drySource } = hydrator;
  const { repoURL, targetRevision } = hydrateToSourceOf(hydrator);
  return JSON.stringify([
    normalizeGitUrlAllowInvalid(drySource.repoURL),
    drySource.targetRevision,
    normalizeGitUrlAllowInvalid(repoURL),
    targetRevision,
  ]);
}

/** What the log says about a group. */
export function logFieldsOf(hydrator: SourceHydrator): LogFields {
  const { drySource } = hydrator;
  const { repoURL, targetRevision } = hydrateToSourceOf(hydrator);
  return {
    sourceRepoURL: sanitizeRepoUrl(drySource.repoURL),
    sourceTargetRevision: drySource.targetRevision,
    destinationRepoURL: sanitizeRepoUrl(repoURL),
    destinationBranch: targetRevision,
  };
}
