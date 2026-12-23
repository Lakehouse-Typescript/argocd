/** Lists the references of a remote repository, and caches them. */
import { randomUUID } from 'node:crypto';
import { sleep } from '../async.ts';
import { ArgoError, type ArgoErrorCode } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type HttpRequest, readBody, readErrorText, sendRequest } from './http.ts';
import { shortRefName } from './revision.ts';

const MAX_ADVERTISEMENT_BYTES = 256 * 1024 * 1024;
const HASH_LENGTH = 40;

/** A branch, tag or other reference; `HEAD` usually has a `target` instead of a `hash`. */
export type GitReference = { name: string; hash: string } | { name: string; target: string };

/** True for branches. */
export const isBranch = (ref: GitReference): boolean => ref.name.startsWith('refs/heads/');

/** The short names of all tags. */
export const tagNames = (refs: readonly GitReference[]): string[] =>
  refs.filter((ref) => ref.name.startsWith('refs/tags/')).map((ref) => shortRefName(ref.name));

/** Asks an HTTP(S) server for the references of a repository. `request.url` is the URL of the repository. */
export async function listHttpReferences(request: HttpRequest): Promise<GitReference[]> {
  const url = `${request.url}/info/refs?service=git-upload-pack`;
  const response = await sendRequest({ ...request, url, maxRedirects: 0 });
  if (response.status < 200 || response.status > 299) {
    const reason = await readErrorText(response);
    const known = HTTP_ERRORS.get(response.status);
    if (known) throw new ArgoError(known.code, `${known.text}: ${reason}`);
    throw new ArgoError(
      response.status < 500 ? 'GIT_FAILED' : 'UNAVAILABLE',
      `unexpected client error: unexpected requesting "${response.url}" status code: ${response.status}`,
    );
  }
  return parseAdvertisement(await readBody(response, MAX_ADVERTISEMENT_BYTES));
}

const HTTP_ERRORS = new Map<number, { code: ArgoErrorCode; text: string }>([
  [401, { code: 'UNAUTHENTICATED', text: 'authentication required' }],
  [403, { code: 'PERMISSION_DENIED', text: 'authorization failed' }],
  [404, { code: 'NOT_FOUND', text: 'repository not found' }],
]);

/** Splits data in the pkt-line format of Git; a flush packet is an empty string. */
function* packetLines(data: Buffer): Generator<string> {
  let offset = 0;
  while (offset < data.length) {
    const header = data.toString('latin1', offset, offset + 4);
    const length = /^[0-9a-fA-F]{4}$/.test(header) ? Number.parseInt(header, 16) : -1;
    if (length !== 0 && (length <= 4 || offset + length > data.length)) {
      throw new ArgoError('GIT_FAILED', 'invalid pkt-len found');
    }
    const line = data.toString('utf8', offset + 4, offset + length);
    if (line.startsWith('ERR ')) throw new ArgoError('GIT_FAILED', line.slice(4).trim());
    yield length === 0 ? '' : line.replace(/\n$/, '');
    offset += length || 4;
  }
}

/** Reads the answer of `git-upload-pack` with its list of references. */
export function parseAdvertisement(data: Buffer): GitReference[] {
  const lines = [...packetLines(data)];
  // Over HTTP, the list comes after the name of the service and a flush packet.
  if (lines[0]?.startsWith('#')) lines.splice(0, lines[1] === '' ? 2 : 1);
  const end = lines.indexOf('');
  const [first = '', ...rest] = end < 0 ? lines : lines.slice(0, end);
  if (first === '' || first.startsWith('0'.repeat(HASH_LENGTH))) {
    throw new ArgoError('GIT_FAILED', 'remote repository is empty');
  }
  const [firstRef = '', capabilities = ''] = first.split('\0', 2);
  const found = new Map<string, string>();
  for (const line of [firstRef, ...rest]) {
    if (line.startsWith('shallow ')) continue;
    const [, hash, name] = /^([0-9a-f]{40}) (\S+)$/i.exec(line) ?? [];
    if (hash === undefined || name === undefined) {
      throw new ArgoError('GIT_FAILED', `malformed ref data: ${JSON.stringify(line.slice(0, 100))}`);
    }
    found.set(name, hash.toLowerCase());
  }
  const symbolic = [...capabilities.matchAll(/(?:^| )symref=([^: ]+):([^ ]+)/g)].map(
    ([, name = '', target = '']): [string, string] => [name, target],
  );
  return toReferences(found, new Map(symbolic));
}

/** Reads the output of `git ls-remote --symref`. */
export function parseLsRemote(output: string): GitReference[] {
  const found = new Map<string, string>();
  const symbolic = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [value = '', name] = line.split('\t', 2);
    if (name === undefined) continue;
    if (value.startsWith('ref: ')) symbolic.set(name, value.slice(5));
    else found.set(name, value);
  }
  if (found.size === 0) throw new ArgoError('GIT_FAILED', 'remote repository is empty');
  return toReferences(found, symbolic);
}

/** Joins hashes and symbolic references. An annotated tag gets the hash of its commit instead of its own. */
function toReferences(found: Map<string, string>, symbolic: Map<string, string>): GitReference[] {
  const references: GitReference[] = [];
  for (const [name, hash] of found) {
    if (name.endsWith('^{}')) continue;
    const target = symbolic.get(name) ?? (name === 'HEAD' ? guessHead(found, hash) : undefined);
    if (target !== undefined) references.push({ name, target });
    else references.push({ name, hash: found.get(`${name}^{}`) ?? hash });
  }
  return references;
}

/** Old servers do not tell which branch `HEAD` is: take one with the same commit, `master` first. */
function guessHead(found: Map<string, string>, hash: string): string | undefined {
  if (found.get('refs/heads/master') === hash) return 'refs/heads/master';
  return [...found.keys()].sort().find((name) => name.startsWith('refs/heads/') && found.get(name) === hash);
}

/** Keeps the references of repositories, and makes sure that only one caller fetches them. */
export interface ReferenceCache {
  /** The cached references, the id of the lock on the entry, or neither. */
  get(repoUrl: string): Promise<{ references?: GitReference[]; lockId?: string }>;
  /** Locks the entry for a limited time when it has neither a value nor a lock. */
  lock(repoUrl: string, lockId: string): Promise<void>;
  /** Stores references, which ends a lock. */
  set(repoUrl: string, references: GitReference[]): Promise<void>;
  /** Removes the lock when it is still the own one. */
  unlock(repoUrl: string, lockId: string): Promise<void>;
  /** How long to wait for another caller; 0 means that locks are not used. */
  readonly lockTimeoutMs: number;
}

/**
 * Returns the cached references, or fetches and caches them. Callers with `useCache` wait for each other, so that
 * a burst of requests for one repository asks the remote only once.
 */
export async function cachedReferences(
  repoUrl: string,
  options: { cache: ReferenceCache; useCache: boolean; signal?: AbortSignal | undefined; logger?: Logger },
  fetchReferences: () => Promise<GitReference[]>,
): Promise<GitReference[]> {
  const { cache, useCache, signal, logger = silentLogger } = options;
  const lockId = randomUUID();
  if (useCache) {
    const cached = await getOrLock(repoUrl, cache, lockId, signal);
    if (cached) return cached;
  }
  let isStored = false;
  try {
    const references = await fetchReferences();
    try {
      await cache.set(repoUrl, references);
      isStored = true;
    } catch (error) {
      logger.warn('Failed to store git references to cache', { error });
    }
    return references;
  } finally {
    if (useCache && !isStored) {
      await cache.unlock(repoUrl, lockId).catch((error: unknown) => {
        logger.debug('Error unlocking git references from cache', { error });
      });
    }
  }
}

/** Returns the cached references, or `undefined` when the caller must fetch them. */
async function getOrLock(
  repoUrl: string,
  cache: ReferenceCache,
  lockId: string,
  signal: AbortSignal | undefined,
): Promise<GitReference[] | undefined> {
  const deadline = Date.now() + cache.lockTimeoutMs;
  while (Date.now() < deadline) {
    let entry = await cache.get(repoUrl);
    if (!entry.references?.length && entry.lockId === undefined) {
      await cache.lock(repoUrl, lockId);
      entry = await cache.get(repoUrl);
    }
    if (entry.references?.length) return entry.references;
    if (entry.lockId === lockId) return undefined;
    await sleep(100, signal);
  }
  return undefined;
}
