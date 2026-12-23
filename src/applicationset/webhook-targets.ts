/** Says whether a repository and a revision in a specification are those of a webhook event. */
import { ArgoError } from '../errors.ts';
import { quoteMeta } from '../gotemplate/regex.ts';
import { emptyUrl, formatUrl, hostname, parseUrl, type Url } from '../gotemplate/url.ts';
import { parseConstraint, SemverError, tryParseVersion } from '../semver/index.ts';
import { compileRegexp, type TextTest } from './regexp.ts';

/** What the name of a user in a URL looks like. */
const USER = String.raw`[\w\.][\w\.-]{0,30}[\w\.\$-]?`;

/**
 * Recognizes all URLs of a repository, for HTTP and for SSH, by the address of its page. Throws INVALID_ARGUMENT when
 * the address is not a URL.
 */
export function repositoryUrlTest(pageUrl: string): TextTest {
  const { host, path } = hostAndPath(pageUrl);
  return compileRegexp(
    String.raw`(?i)^((https?|ssh)://)?(${USER}@)?((alt)?ssh\.)?${host}(:\d+)?[:/]${path}(\.git)?$`,
  );
}

/** Recognizes the URLs of an API by the address of anything in it. Throws INVALID_ARGUMENT like {@link repositoryUrlTest}. */
export function apiUrlTest(url: string): TextTest {
  return compileRegexp(String.raw`(?i)^(https?://)?(${USER}@)?${hostAndPath(url).host}(:\d+)?/?$`);
}

/** The host of a URL without its port. Throws INVALID_ARGUMENT when it is not a URL. */
export const hostOf = (url: string): string => hostname(parse(url).host);

/** Host and path as parts of a regular expression. */
function hostAndPath(text: string): { host: string; path: string } {
  const { host, path, rawPath } = parse(text);
  const escapedPath = formatUrl({ ...emptyUrl(), path, rawPath });
  return { host: quoteMeta(hostname(host)), path: quoteMeta(escapedPath.replace(/^\//, '')) };
}

function parse(url: string): Url {
  try {
    return parseUrl(url);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', `failed to parse URL '${url}'`, { cause: error });
  }
}

/** True when a new revision is the target revision, or a version that satisfies it. */
export function isRevisionWanted(revision: string, targetRevision: string): boolean {
  if (revision === targetRevision) return true;
  const version = tryParseVersion(revision);
  if (!version) return false;
  try {
    return parseConstraint(targetRevision).check(version);
  } catch (error) {
    if (error instanceof SemverError) return false;
    throw error;
  }
}

/** The URL of an OCI repository without the parts that make no difference. */
export const normalizeOciUrl = (url: string): string =>
  url
    .replace(/^oci:\/\//, '')
    .replace(/\/$/, '')
    .toLowerCase();
