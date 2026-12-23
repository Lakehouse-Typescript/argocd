/** Links that come from the content of clusters and repositories. Only http and https are ever followed. */

/** The address when a browser may open it, else undefined. */
export function safeUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A link with a title. */
export interface TitledLink {
  readonly title: string;
  readonly url: string;
}

/**
 * The links of an application or a resource. Annotations may give a title, as in `Shop|https://shop.example.com`.
 * Links with titles come first.
 */
export function externalLinks(urls: readonly string[] = []): TitledLink[] {
  const links = urls.flatMap((text) => {
    const bar = text.indexOf('|');
    const url = safeUrl(text.slice(bar + 1));
    return url ? [{ title: bar > 0 ? text.slice(0, bar) : '', url }] : [];
  });
  const rank = ({ title, url }: TitledLink): string => (title === '' ? `1${url}` : `0${title}`);
  return links
    .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
    .map(({ title, url }) => ({ title: title || url.replace(/^https?:\/\//, '').replace(/\/$/, ''), url }));
}

const HASH = /^(sha256:)?[0-9a-f]{7,64}$/;

/** True for the hash of a commit or an image, in contrast to a branch, a tag or a version. */
export const isHash = (revision: string): boolean => HASH.test(revision);

/** The first characters of a hash. Other revisions stay as they are. */
export function shortRevision(revision: string): string {
  if (!isHash(revision)) return revision;
  return revision.startsWith('sha256:') ? revision.slice(0, 14) : revision.slice(0, 7);
}

interface Forge {
  readonly web: string;
  readonly kind: 'github' | 'gitlab' | 'bitbucket' | 'bitbucket-server';
}

/** Finds the pages of a repository at the hosts whose addresses are known. */
function forgeOf(repository: string): Forge | undefined {
  // The short form of SSH: git@host:owner/name.git
  const short = /^(?:[\w.-]+@)?([\w.-]+\.[\w-]+):(?!\/)(.+)$/.exec(repository);
  let url: URL;
  let path: string;
  try {
    url = new URL(short ? `ssh://${short[1]}/${short[2]}` : repository);
    path = decodeURI(url.pathname);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:', 'ssh:'].includes(url.protocol)) return undefined;
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!path.includes('/')) return undefined;
  const host = url.hostname;
  const isHttp = url.protocol !== 'ssh:';
  const web = `${isHttp ? url.protocol : 'https:'}//${isHttp ? url.host : host}`;
  const page = (rest: string): string => encodeURI(`${web}/${rest}`);
  if (host.startsWith('github')) return { web: page(path), kind: 'github' };
  if (host === 'gitlab.com') return { web: page(path), kind: 'gitlab' };
  if (host === 'bitbucket.org') return { web: page(path), kind: 'bitbucket' };
  if (host.startsWith('bitbucket')) {
    const [owner = '', name = ''] = path.replace(/^scm\//, '').split('/');
    const home = owner.startsWith('~') ? `users/${owner.slice(1)}` : `projects/${owner}`;
    return { web: page(`${home}/repos/${name}`), kind: 'bitbucket-server' };
  }
  return undefined;
}

/** The page of a repository. */
export const repositoryPage = (repository: string): string | undefined => forgeOf(repository)?.web;

/** The page of a commit, a branch or a tag, or of a directory in it. */
export function revisionPage(repository: string, revision: string, directory = ''): string | undefined {
  const forge = forgeOf(repository);
  if (!forge) return undefined;
  const { web, kind } = forge;
  const path = directory === '' || directory === '.' ? '' : `/${encodeURI(directory.replace(/^\/+/, ''))}`;
  const reference = encodeURI(revision || 'HEAD');
  const isCommit = isHash(revision) && path === '';
  switch (kind) {
    case 'github':
      return `${web}/${isCommit ? 'commit' : 'tree'}/${reference}${path}`;
    case 'gitlab':
      return `${web}/-/${isCommit ? 'commit' : 'tree'}/${reference}${path}`;
    case 'bitbucket':
      return `${web}/${isCommit ? 'commits' : 'src'}/${reference}${path}`;
    case 'bitbucket-server':
      if (isCommit) return `${web}/commits/${reference}`;
      return `${web}/browse${path}${reference === 'HEAD' ? '' : `?at=${encodeURIComponent(revision)}`}`;
  }
}
