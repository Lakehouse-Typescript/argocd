/** Asks Bitbucket what a push has changed, because its events do not tell. */
import type { Repository } from '../api/types.ts';
import { ArgoError, errorMessage, withContext } from '../errors.ts';
import { readBody, sendRequest } from '../git/http.ts';
import { parseUrl } from '../gotemplate/url.ts';
import { getArray, getNumber, getPath, getString, parseJson } from '../json/index.ts';
import type { Logger } from '../log.ts';
import type { BitbucketRepository, PushEvent } from './events.ts';

/** Bitbucket Cloud has only this address. An event may name another one, which must not get any credentials. */
const CLOUD_API = 'https://api.bitbucket.org/2.0';
const PAGE_SIZE = 1000;
const MAX_PAGES = 100;
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** What a push has changed. */
export type PushedChanges = Pick<PushEvent, 'changedFiles' | 'touchedHead'>;

/** Reads JSON from a path of an API. */
type Read = (path: string) => Promise<unknown>;

/** Options of {@link readBitbucketChanges}. */
export interface BitbucketOptions {
  /** Has the credentials for the requests. Bitbucket Cloud is asked without any when there is none. */
  readonly repository: Repository | undefined;
  /** Another address of the API of Bitbucket Cloud, for tests. */
  readonly cloudApi?: string;
  readonly logger: Logger;
  readonly signal: AbortSignal;
}

/**
 * Asks for the changed files and the default branch. What cannot be found out counts as "everything may have changed":
 * no files, and `touchedHead` is true.
 */
export async function readBitbucketChanges(
  event: PushEvent,
  bitbucket: BitbucketRepository,
  options: BitbucketOptions,
): Promise<PushedChanges> {
  const { repository, cloudApi = CLOUD_API, logger } = options;
  const { kind, owner, slug } = bitbucket;
  const isCloud = kind === 'cloud';
  if (!isCloud && !repository) return { changedFiles: [], touchedHead: true };
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const headers = authorizationOf(repository, isCloud);
  const root = isCloud
    ? `${cloudApi}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`
    : `${serverUrl(event.repositoryUrl)}/rest/api/1.0/projects/${encodeURIComponent(owner)}/repos/${encodeURIComponent(slug)}`;
  const read: Read = (path) => readJson(root + path, headers, signal);
  const attempt = async <T>(what: string, work: Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      logger.warn(`error fetching ${what} from Bitbucket: ${errorMessage(error)}`);
      return otherwise;
    }
  };
  const files = isCloud ? cloudFiles(read, event) : serverFiles(read, event);
  const branch = isCloud ? cloudDefaultBranch(read) : serverDefaultBranch(read);
  const [changedFiles, defaultBranch] = await Promise.all([
    attempt('changed files', files, []),
    attempt('the default branch', branch, event.revision),
  ]);
  return { changedFiles, touchedHead: defaultBranch === event.revision };
}

async function cloudFiles(read: Read, { before, after }: PushEvent): Promise<string[]> {
  const range = encodeURIComponent(`${before}..${after}`);
  return allPages(async (page) => {
    const answer = await read(`/diffstat/${range}?merge=false&page=${page || 1}`);
    // A file that was deleted or moved away also matters to those who used it.
    const items = getArray(answer, 'values').flatMap((change) => [
      getString(change, 'new', 'path'),
      getString(change, 'old', 'path'),
    ]);
    return { items, next: getString(answer, 'next') === '' ? undefined : (page || 1) + 1 };
  });
}

const cloudDefaultBranch = async (read: Read): Promise<string> =>
  getString(await read(''), 'mainbranch', 'name');

async function serverFiles(read: Read, { before, after }: PushEvent): Promise<string[]> {
  const range = `since=${encodeURIComponent(before)}&until=${encodeURIComponent(after)}`;
  return allPages(async (start) => {
    const answer = await read(`/changes?limit=${PAGE_SIZE}&${range}&start=${start}`);
    const items = getArray(answer, 'values').flatMap((change) => [
      getString(change, 'path', 'toString'),
      getString(change, 'srcPath', 'toString'),
    ]);
    const isLast = getPath(answer, 'isLastPage') === true;
    return { items, next: isLast ? undefined : getNumber(answer, 'nextPageStart') };
  });
}

const serverDefaultBranch = async (read: Read): Promise<string> =>
  getString(await read('/branches/default'), 'displayId');

/** Reads page by page. Throws when there is no end: a part of the files would hide changes. */
async function allPages(
  read: (position: number) => Promise<{ items: string[]; next: number | undefined }>,
): Promise<string[]> {
  const files = new Set<string>();
  let position = 0;
  for (let count = 0; count < MAX_PAGES; count++) {
    const { items, next } = await read(position);
    for (const item of items) if (item !== '') files.add(item);
    if (next === undefined) return [...files];
    position = next;
  }
  throw new ArgoError('UNAVAILABLE', `the list has more than ${MAX_PAGES} pages`);
}

/** Credentials as each of the two products expects them. */
function authorizationOf(repository: Repository | undefined, isCloud: boolean): Record<string, string> {
  const { username = '', password = '', bearerToken = '' } = repository ?? {};
  if (username !== '' && password !== '') {
    if (isCloud && username === 'x-token-auth') return { authorization: `Bearer ${password}` };
    return { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
  }
  return bearerToken === '' ? {} : { authorization: `Bearer ${bearerToken}` };
}

/** `https://example.com/bitbucket` for `https://example.com/bitbucket/scm/project/repository.git`. */
function serverUrl(cloneUrl: string): string {
  const { scheme, host, path } = parseUrl(cloneUrl);
  if (scheme === '' || host === '')
    throw new ArgoError('INVALID_ARGUMENT', `invalid Bitbucket Server clone URL '${cloneUrl}'`);
  const end = path.indexOf('/scm/');
  return `${scheme}://${host}${end === -1 ? '' : path.slice(0, end)}`;
}

async function readJson(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const response = await sendRequest({ url, headers: { accept: 'application/json', ...headers }, signal });
  const body = await readBody(response, MAX_ANSWER_BYTES);
  if (response.status !== 200)
    throw new ArgoError('UNAVAILABLE', `the server answered ${response.statusText}`);
  return withContext(
    'invalid answer',
    Promise.resolve().then(() => parseJson(body.toString('utf8'))),
  );
}
