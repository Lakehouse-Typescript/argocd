/** Revisions: commit ids, names of references, and semantic version constraints over tags. */
import { ArgoError, errorMessage } from '../errors.ts';
import { compareVersions, parseConstraint, tryParseVersion, type Version } from '../semver/index.ts';

/** True for a full commit id of 40 hexadecimal digits. */
export const isCommitSha = (revision: string): boolean => /^[0-9A-Fa-f]{40}$/.test(revision);

/** True for text that may be the start of a commit id: at least 7 hexadecimal digits. */
export const isTruncatedCommitSha = (revision: string): boolean => /^[0-9A-Fa-f]{7,}$/.test(revision);

/** The name of a reference without `refs/heads/`, `refs/tags/`, `refs/remotes/` or `refs/`. */
export function shortRefName(name: string): string {
  const short = /^refs\/(?:heads\/|tags\/|remotes\/)?([^\s]+)/.exec(name)?.[1];
  return short ?? name;
}

/** True when the revision is not written as a full reference name such as `refs/heads/main`. */
export const isShortRef = (revision: string): boolean => shortRefName(revision) === revision;

/**
 * Throws when a revision, branch or tag given by a user could be taken for an option of `git`, or contains
 * characters that no reference name can have.
 */
export function assertSafeRevision(revision: string): void {
  if (revision.startsWith('-') || /[\x00-\x20\x7f]/.test(revision)) {
    throw new ArgoError('INVALID_ARGUMENT', `invalid revision ${JSON.stringify(revision)}`);
  }
}

/** True when the revision is a constraint such as `1.*` or `>=1.2`; an exact version such as `v1.0` is not one. */
export function isVersionConstraint(revision: string): boolean {
  if (tryParseVersion(revision)) return false;
  try {
    parseConstraint(revision);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the tag for a revision. An exact version is returned as it is, even if no such tag exists. For a constraint
 * the highest matching version is returned; NOT_FOUND is thrown when there is none. With `tagPrefix` only tags that
 * start with it take part, and the rest of the tag is compared.
 */
export function maxVersion(revision: string, tags: readonly string[], tagPrefix = ''): string {
  const versions = tags.filter((tag) => tag.startsWith(tagPrefix)).map((tag) => tag.slice(tagPrefix.length));
  if (tryParseVersion(revision)) return tagPrefix + revision;
  let constraint: ReturnType<typeof parseConstraint>;
  try {
    constraint = parseConstraint(revision);
  } catch (error) {
    if (tagPrefix !== '') {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `tagPrefix "${tagPrefix}" requires targetRevision to be a semver constraint, but "${revision}" is not a valid constraint`,
      );
    }
    if (versions.includes(revision)) return revision;
    throw new ArgoError('INVALID_ARGUMENT', `failed to determine semver constraint: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  let best: { tag: string; version: Version } | undefined;
  for (const tag of versions) {
    const version = tryParseVersion(tag);
    if (!version || !constraint.check(version)) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { tag, version };
  }
  if (!best) {
    throw new ArgoError('NOT_FOUND', `version matching constraint not found in ${versions.length} tags`);
  }
  return tagPrefix + best.tag;
}
