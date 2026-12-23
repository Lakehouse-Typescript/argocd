/** URLs of repositories for texts that other people can read. */
import { sanitizeRepoUrl, tryParseUrl } from './url.ts';

/** The password in a repository URL, if there is one. */
export const passwordOf = (url: string): string | undefined =>
  /:(.+)$/s.exec(tryParseUrl(url)?.userinfo ?? '')?.[1];

/** The URL for logs, metrics, files and commit messages, which other people can read. */
export const withoutPassword = (url: string): string => (passwordOf(url) ? sanitizeRepoUrl(url) : url);
