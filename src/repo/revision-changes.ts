/** Finds out whether a new commit matters for an application, and if not, keeps its manifests. */
import type { RefTarget, Repository } from '../api/types.ts';
import { isChartSource, isOciSource } from '../application/index.ts';
import { haveRelevantChanges } from '../application/paths.ts';
import { ArgoError } from '../errors.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { Logger } from '../log.ts';
import { causeText } from '../settings/status-error.ts';
import { internal, requireRepo } from './contents.ts';
import type { GitRepositories } from './git-repositories.ts';
import { referenceOf } from './helm-values.ts';
import { cacheKeys, manifestKey, type RepoCache } from './repo-cache.ts';
import type { UpdateRevisionForPathsRequest, UpdateRevisionForPathsResponse } from './types.ts';

/** What {@link updateRevisionForPaths} works with. */
export interface ChangesContext {
  git: GitRepositories;
  cache: RepoCache;
  logger: Logger;
}

interface Comparison {
  /** The commit of the new revision. */
  current: string;
  /** The commit of the last sync. */
  synced: string;
  hasChanges: boolean;
}

/**
 * Compares the sources of an application with those of its last sync. When none of the paths that matter changed, the
 * cached manifests are moved to the new commit, so that they are not generated again.
 */
export async function updateRevisionForPaths(
  request: UpdateRevisionForPathsRequest,
  context: ChangesContext,
  signal?: AbortSignal,
): Promise<UpdateRevisionForPathsResponse> {
  const { repo, applicationSource: source, paths = [], revision = '', syncedRevision = '' } = request;
  requireRepo(repo);
  // Without paths everything matters.
  if (paths.length === 0) return { changes: true };
  const isGit = isGitSource(repo, isChartSource(source) || isOciSource(source));
  if (!isGit && Object.keys(request.refSources ?? {}).length === 0) return {};
  const compare = (target: Repository, current: string, synced: string): Promise<Comparison> =>
    compareCommits(target, current, synced, request, context, signal);

  const own =
    isGit && syncedRevision !== revision
      ? await compare(repo, revision, syncedRevision)
      : { current: revision, synced: syncedRevision, hasChanges: false };
  if (own.hasChanges) return { revision: own.current, changes: true };

  const [synced, current] = [new Map<string, string>(), new Map<string, string>()];
  let isSame = own.current === own.synced || !isGit;
  for (const [name, target] of syncedReferences(request)) {
    const wanted = request.refSources?.[name]?.TargetRevision ?? '';
    const { TargetRevision: old, Repo } = target;
    const result =
      old === wanted ? { current: old, synced: old, hasChanges: false } : await compare(Repo, wanted, old);
    if (result.hasChanges) return { revision: own.current, changes: true };
    isSame &&= result.current === result.synced;
    const url = normalizeGitUrl(Repo.repo ?? '');
    current.set(url, result.current);
    synced.set(url, result.synced);
  }
  if (!isSame) {
    const from = manifestKey(request, own.synced, synced);
    await moveManifests(from, manifestKey(request, own.current, current), context);
  }
  return { changes: false, revision: own.current };
}

/** An untyped repository is one for Git, unless the application says that it has charts or images. */
const isGitSource = ({ type, repo = '' }: Repository, isOther: boolean): boolean =>
  type ? type === 'git' : !repo.startsWith('oci://') && !isOther;

/** The sources of the last sync that the value files of the application name. */
function syncedReferences(request: UpdateRevisionForPathsRequest): Map<string, RefTarget> {
  const { applicationSource: source, hasMultipleSources, syncedRefSources = {} } = request;
  const found = new Map<string, RefTarget>();
  if (!hasMultipleSources || !source.helm) return found;
  const { valueFiles = [], fileParameters = [] } = source.helm;
  for (const file of [...valueFiles, ...fileParameters.map(({ path = '' }) => path)]) {
    const name = referenceOf(file);
    if (name === undefined) continue;
    const target = Object.hasOwn(syncedRefSources, name) ? syncedRefSources[name] : undefined;
    if (!target) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `source referenced ${quote(name)}, but no source has a 'ref' field defined`,
      );
    }
    found.set(name, target);
  }
  return found;
}

async function compareCommits(
  repo: Repository,
  revision: string,
  syncedRevision: string,
  request: UpdateRevisionForPathsRequest,
  context: ChangesContext,
  signal: AbortSignal | undefined,
): Promise<Comparison> {
  const { git, cache } = context;
  const options = { useCache: !request.noRevisionCache, signal };
  // Like the original, which leaves the revision out of the first error by mistake.
  const step = 'unable to resolve git revision ';
  const { client, commit: current } = await internal(step, git.resolve(repo, revision, options));
  const resolving = git.resolveWith(client, syncedRevision, signal);
  const synced = await internal(step + current, resolving);
  if (current === synced) return { current, synced, hasChanges: false };
  const key = cacheKeys.gitChanges(repo.repo ?? '', current, synced);
  const files =
    (await cache.recall<string[]>(key)) ?? (await changedFiles(repo, current, synced, context, signal));
  // Without a comparison everything may have changed. This must not be remembered as "no files".
  if (!files) return { current, synced, hasChanges: true };
  await cache.remember(key, files);
  const hasChanges = files.length > 0 && haveRelevantChanges(request.paths ?? [], files);
  return { current, synced, hasChanges };
}

/** The files that differ between two commits; `undefined` when they cannot be compared. */
async function changedFiles(
  repo: Repository,
  current: string,
  synced: string,
  { git, logger }: ChangesContext,
  signal: AbortSignal | undefined,
): Promise<string[] | undefined> {
  const { repo: url = '', depth } = repo;
  const client = git.client(repo);
  const checkout = git.checkOut(client, current, { submodules: false, depth, signal });
  const release = await internal(`unable to checkout git repo ${url} with revision ${current}`, checkout);
  try {
    await git.fetchCommit(client, synced, depth, signal);
    return await client.changedFiles(synced, current, signal);
  } catch (error) {
    const range = `from ${synced} to ${current}`;
    logger.warn(
      `Unable to get changed files for repo ${url} ${range}, treating source as changed: ${causeText(error)}`,
    );
    return undefined;
  } finally {
    await release();
  }
}

/** Failing to move manifests only means that they are generated again. */
async function moveManifests(from: string, to: string, { cache, logger }: ChangesContext): Promise<void> {
  try {
    if (await cache.moveManifests(from, to)) logger.info('manifest cache moved', { from, to });
    else logger.info('manifest cache miss while moving manifests cache to the new revision');
  } catch (error) {
    logger.warn(`error updating cached revision: ${causeText(error)}`);
  }
}
