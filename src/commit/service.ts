/** Commits hydrated manifests: what the commit server of the original does for a request. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Repository } from '../api/types.ts';
import { ArgoError, errorMessage, isArgoError, withContext, wrapError } from '../errors.ts';
import { GitClient, type GitClientOptions } from '../git/client.ts';
import { type CredentialContext, gitCredentials, isInsecure, proxyOf } from '../git/creds.ts';
import type { Environment } from '../git/env.ts';
import { CommandError, type CommandOptions, type Redactor, redactSecrets } from '../git/exec.ts';
import { GitPublisher } from '../git/publisher.ts';
import { normalizeGitUrlAllowInvalid } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { isObject, own, stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { fileErrorText } from '../repo/files.ts';
import { KeyedMutex } from '../repo/locks.ts';
import { writeForPaths } from './files.ts';
import { jsonError, jsonTypeError } from './json-error.ts';
import { hydrationMetadata } from './metadata.ts';
import { type CommitMetrics, noMetrics } from './metrics.ts';
import { passwordOf, withoutPassword } from './public-url.ts';
import { RootDirectory } from './root-directory.ts';
import { isSignedWith, type SigningKey } from './signing.ts';
import type {
  CallOptions,
  CommitHydratedManifestsRequest,
  CommitHydratedManifestsResponse,
  CommitService,
} from './types.ts';

/** Where Git keeps the notes that say which dry commit a hydrated commit has the manifests of. */
const NOTES = 'hydrator.metadata';

/** Options of {@link GitCommitService}. */
export interface GitCommitServiceOptions {
  /** Passes the credentials of the requests to Git. */
  credentials: CredentialContext;
  /** Signs all commits. A commit whose signature is not as expected is never pushed. */
  signing?: { key: SigningKey; gpgHome: string } | undefined;
  metrics?: CommitMetrics;
  /** Variables for `git`; the ones of this process by default. */
  env?: Environment;
  logger?: Logger;
}

/** A checked request. */
interface Target {
  repo: Repository;
  repoUrl: string;
  syncBranch: string;
  targetBranch: string;
  drySha: string;
}

/** Commits hydrated manifests to Git repositories with the `git` command, in a new clone for every request. */
export class GitCommitService implements CommitService {
  readonly #options: GitCommitServiceOptions;
  readonly #metrics: CommitMetrics;
  readonly #logger: Logger;
  /** Without it, requests for the same branch would start from the same commit and all but one fail to push. */
  readonly #branches = new KeyedMutex();

  constructor(options: GitCommitServiceOptions) {
    this.#options = options;
    this.#metrics = options.metrics ?? noMetrics;
    this.#logger = options.logger ?? silentLogger;
  }

  /**
   * Writes the manifests to the target branch and returns the commit that has them. That is an older commit when the
   * manifests did not change. Both branches are created if necessary. Aborting has no effect once the push started.
   */
  async commitHydratedManifests(
    request: CommitHydratedManifestsRequest,
    options: CallOptions = {},
  ): Promise<CommitHydratedManifestsResponse> {
    const { repo, targetBranch, drySha } = request;
    const logger = this.#logger.with({ branch: targetBranch ?? '', drySHA: drySha ?? '' });
    const done = this.#metrics.commitRequest(withoutPassword(repo?.repo ?? ''));
    try {
      const target = checkRequest(request);
      const key = `${normalizeGitUrlAllowInvalid(target.repoUrl)}\0${target.targetBranch}`;
      const work = (): Promise<string> => this.#handle(target, request, logger, options.signal);
      const hydratedSha = await this.#branches.run(key, work, options.signal);
      logger.info('Successfully handled commit request');
      done(true);
      return { hydratedSha };
    } catch (error) {
      logger.error('failed to handle commit request', { error, output: outputOf(error) });
      done(false);
      throw error;
    }
  }

  async #handle(
    target: Target,
    request: CommitHydratedManifestsRequest,
    logger: Logger,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'argocd-commit-'));
    try {
      const client = await withContext(
        'failed to init git client',
        this.#clone(target, request, join(directory, 'clone'), signal),
      );
      return await this.#commit(client, target, request, logger);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        logger.error('failed to cleanup temp dir', { error: fileErrorText(error) });
      });
    }
  }

  async #clone(
    { repo }: Target,
    { authorName, authorEmail }: CommitHydratedManifestsRequest,
    root: string,
    signal: AbortSignal | undefined,
  ): Promise<PrivateClone> {
    const client = await withContext('failed to create git client', this.#client(repo, root, signal));
    await withContext('failed to init git client', client.init());
    await withContext('failed to clone repo', client.fetch());
    const git = new GitPublisher(client);
    const author = git.setAuthor(authorName || 'Argo CD', authorEmail || 'argo-cd@example.com');
    await withContext('failed to set author', author);
    return client;
  }

  async #client(repo: Repository, root: string, signal: AbortSignal | undefined): Promise<PrivateClone> {
    const { credentials, signing, env } = this.#options;
    const options: GitClientOptions = {
      repoUrl: repo.repo ?? '',
      root,
      credentials: gitCredentials(repo, credentials),
      insecure: isInsecure(repo),
      enableLfs: repo.enableLfs === true,
      proxy: proxyOf(repo),
      trust: credentials.trust,
      observe: (operation, url) => this.#metrics.gitRequest(operation, withoutPassword(url)),
      logger: this.#logger,
      ...(signing ? { gpgHome: signing.gpgHome } : {}),
      ...(env ? { env } : {}),
    };
    return new PrivateClone(options, signal);
  }

  async #commit(
    client: PrivateClone,
    { repoUrl, syncBranch, targetBranch, drySha }: Target,
    request: CommitHydratedManifestsRequest,
    logger: Logger,
  ): Promise<string> {
    const git = new GitPublisher(client);
    await withContext('failed to checkout sync branch', git.checkoutOrOrphan(syncBranch, false));
    const checkout = git.checkoutOrNew(targetBranch, syncBranch, false);
    await withContext('failed to checkout target branch', checkout);
    const current = await withContext('failed to get commit SHA', client.currentCommit());
    if ((await hydratedFrom(git, current)) === drySha) return current;

    const files = writeForPaths({
      root: new RootDirectory(client.root),
      metadata: hydrationMetadata(repoUrl, drySha, request.dryCommitMetadata, logger),
      paths: request.paths ?? [],
      readmeTemplate: request.readmeMessage ?? '',
      hasChanged: (path) => git.hasFileChanged(path),
    });
    const hasChanges = await withContext('failed to write manifests', files);
    const commit = hasChanges ? await this.#createCommit(client, git, request.commitMessage ?? '') : current;
    // From here on the work is finished even when nobody waits for it: a commit without its note would be made again.
    client.signal = undefined;
    if (hasChanges) await withContext('failed to push', git.push(targetBranch));
    const note = git.addNote(commit, NOTES, stringifyJson({ drySha }));
    await withContext('failed to add commit note', note);
    return commit;
  }

  async #createCommit(client: PrivateClone, git: GitPublisher, message: string): Promise<string> {
    const key = this.#options.signing?.key;
    const fail = (reason: Parameters<CommitMetrics['signingFailure']>[1], error: ArgoError): never => {
      // A commit that was stopped says nothing about the key.
      if (key && !client.signal?.aborted) {
        this.#metrics.signingFailure(withoutPassword(client.repoUrl), reason);
      }
      throw error;
    };
    await git
      .commit(message, key?.id)
      .catch((error: unknown) => fail('commit', wrapError('failed to commit', error)));
    const commit = await withContext('failed to get commit SHA', client.currentCommit());
    if (!key) return commit;
    const { status, keyId } = await git
      .signatureStatus(commit)
      .catch((error: unknown) =>
        fail('verify', wrapError('failed to verify signature of hydrated commit', error)),
      );
    // `U` is a good signature of a key whose owner nobody vouched for.
    if (status !== 'G' && status !== 'U') {
      const text = `hydrated commit signature status ${quote(status)} is not acceptable (want "G" or "U")`;
      fail('bad_status', new ArgoError('FAILED_PRECONDITION', text));
    }
    if (!isSignedWith(key, keyId)) {
      const text = `hydrated commit signed by key ${quote(keyId)}, expected one of [${key.signingIds.join(' ')}]`;
      fail('wrong_key', new ArgoError('FAILED_PRECONDITION', text));
    }
    return commit;
  }
}

/** A clone that nobody else uses, so that its commands can be stopped at any time. */
class PrivateClone extends GitClient {
  /** Stops all commands. */
  signal: AbortSignal | undefined;
  readonly #redact: Redactor;

  constructor(options: GitClientOptions, signal: AbortSignal | undefined) {
    super(options);
    this.signal = signal;
    this.#redact = redactSecrets([passwordOf(options.repoUrl)]);
  }

  override run(args: readonly string[], options: CommandOptions = {}): Promise<string> {
    return super.run(args, { redact: this.#redact, ...options, signal: options.signal ?? this.signal });
  }
}

function checkRequest(request: CommitHydratedManifestsRequest): Target {
  const { repo, syncBranch, targetBranch, drySha = '' } = request;
  const required = (name: string): ArgoError => new ArgoError('INVALID_ARGUMENT', `${name} is required`);
  if (!repo) throw required('repo');
  if (!repo.repo) throw required('repo URL');
  if (!targetBranch) throw required('target branch');
  if (!syncBranch) throw required('sync branch');
  return { repo, repoUrl: repo.repo, syncBranch, targetBranch, drySha };
}

/** The dry commit that a hydrated commit was made from according to its note. */
async function hydratedFrom(git: GitPublisher, commit: string): Promise<string | undefined> {
  try {
    return drySha(await git.note(commit, NOTES));
  } catch (error) {
    if (isArgoError(error, 'NOT_FOUND')) return undefined;
    throw new ArgoError(
      isArgoError(error) ? error.code : 'INTERNAL',
      `failed to get notes from git ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function drySha(note: string): string {
  let value: unknown;
  try {
    value = JSON.parse(note);
  } catch (error) {
    throw noteError(jsonError(note, error));
  }
  if (value === null) return '';
  if (!isObject(value)) throw noteError(jsonTypeError(value, 'value of type commit.CommitNote'));
  const sha = own(value, 'drySha') ?? '';
  if (typeof sha !== 'string') {
    throw noteError(jsonTypeError(sha, 'struct field CommitNote.drySha of type string'));
  }
  return sha;
}

const noteError = (cause: ArgoError): ArgoError =>
  new ArgoError(cause.code, `json unmarshal failed ${cause.message}`, { cause });

/** What the failed command wrote, for the log. */
function outputOf(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof CommandError) return cause.output;
  }
  return '';
}
