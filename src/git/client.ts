/** A local clone of a Git repository, worked on with the `git` command. */

import { mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { RevisionMetadata, RevisionReference } from '../api/types.ts';
import { retry } from '../async.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage, withContext } from '../errors.ts';
import type { Semaphore } from '../locks.ts';
import { type Logger, silentLogger } from '../log.ts';
import { certificateBundleFor, type TrustPaths, trustPathsFromEnv } from './certs.ts';
import {
  AUTH_HEADER_VARIABLES,
  type GitCredentials,
  noCredentials,
  sshCommandWithoutKey,
  tlsSettingsFor,
} from './creds.ts';
import { globDoublestar } from './doublestar.ts';
import { CommandError, type CommandOptions, execTimeouts, runCommand } from './exec.ts';
import { gpgHomeFromEnv } from './gpg.ts';
import type { ProxySettings } from './proxy.ts';
import { withProxyEnv } from './proxy.ts';
import { parseCommitReferences } from './references.ts';
import {
  cachedReferences,
  type GitReference,
  isBranch,
  listHttpReferences,
  parseLsRemote,
  type ReferenceCache,
  tagNames,
} from './refs.ts';
import {
  assertSafeRevision,
  isCommitSha,
  isShortRef,
  isTruncatedCommitSha,
  isVersionConstraint,
  maxVersion,
  shortRefName,
} from './revision.ts';
import {
  checked,
  parseSignatureList,
  parseTagStatus,
  SIGNATURE_FORMAT,
  type SignedRevision,
} from './signatures.ts';
import { isHttpsUrl, isHttpUrl, isSshUrl, normalizeGitUrl, sanitizeRepoUrl } from './url.ts';

/** Settings that Argo CD needs to work, whatever the configuration of the system says. */
const BUILT_IN_CONFIG = [
  ['maintenance.autoDetach', 'false'],
  ['gc.autoDetach', 'false'],
  // A work tree with a broken `.git` must not be used as a bare repository with the config that is committed there.
  ['safe.bareRepository', 'explicit'],
];

/** A remote operation, for metrics. */
export type GitOperation = 'ls-remote' | 'fetch' | 'push';

/** Options of {@link GitClient}. */
export interface GitClientOptions {
  repoUrl: string;
  /** Directory of the clone. */
  root: string;
  credentials?: GitCredentials;
  /** Ignore certificate and host key errors. */
  insecure?: boolean;
  /** Fetch the files that are stored with Git LFS. */
  enableLfs?: boolean;
  proxy?: ProxySettings;
  trust?: TrustPaths;
  /** Keyring for signature checks. */
  gpgHome?: string;
  /** Caches the list of references. */
  referenceCache?: ReferenceCache;
  /** Use cached references instead of asking the server each time. */
  useCachedReferences?: boolean;
  /** Only tags with this prefix take part in version constraints. */
  tagPrefix?: string;
  /** Override Git settings that would disturb Argo CD; on by default. */
  builtInConfig?: boolean;
  /** Called when a remote operation starts; the returned function is called when it ends. */
  observe?: (operation: GitOperation, repoUrl: string) => () => void;
  /** Limits how many clients ask for references at the same time. */
  listLimit?: Semaphore;
  env?: Environment;
  logger?: Logger;
}

/** Options of {@link GitClient.checkout}. */
export interface CheckoutOptions {
  /** Update the submodules too. */
  submodules?: boolean;
  /** Delete files that are not under version control. */
  clean?: boolean;
}

/**
 * Works on one clone. Operations that change it ignore abort signals and only stop at the time limit for commands:
 * killing them would throw away work that the next request can use, and may leave lock files behind.
 */
export class GitClient {
  readonly root: string;
  readonly repoUrl: string;
  readonly #credentials: GitCredentials;
  readonly #options: GitClientOptions;
  readonly #trust: TrustPaths;
  readonly #env: Environment;
  readonly #logger: Logger;

  constructor(options: GitClientOptions) {
    if (normalizeGitUrl(options.repoUrl) === '' || options.repoUrl.startsWith('-')) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `repository "${sanitizeRepoUrl(options.repoUrl)}" cannot be initialized: repo URL is invalid`,
      );
    }
    this.root = options.root;
    this.repoUrl = options.repoUrl;
    this.#options = options;
    this.#credentials = options.credentials ?? noCredentials;
    this.#env = options.env ?? process.env;
    this.#trust = options.trust ?? trustPathsFromEnv(this.#env);
    this.#logger = options.logger ?? silentLogger;
  }

  /** Creates the clone unless it exists; nothing is fetched yet. */
  async init(): Promise<void> {
    const isRepository = await stat(join(this.root, '.git', 'config')).then(
      () => true,
      () => false,
    );
    if (isRepository) return;
    this.#logger.info(`Initializing ${sanitizeRepoUrl(this.repoUrl)} to ${this.root}`);
    await rm(this.root, { recursive: true, force: true });
    await mkdir(this.root, { recursive: true });
    await this.run(['init', '--quiet', '--initial-branch=master']);
    await this.run(['remote', 'add', 'origin', this.repoUrl]);
  }

  /** Fetches a revision, or all branches and tags; with `depth` only that many commits. */
  async fetch(revision = '', depth = 0): Promise<void> {
    assertSafeRevision(revision);
    const done = this.#options.observe?.('fetch', this.repoUrl);
    try {
      const args = ['fetch', 'origin', ...(revision === '' ? [] : [revision])];
      args.push(...(depth > 0 ? ['--depth', String(depth)] : ['--tags']), '--force', '--prune');
      try {
        await this.runWithCredentials(args);
      } catch (error) {
        await this.#removeOrphanedPacks();
        throw error;
      }
    } finally {
      done?.();
    }
  }

  /** True when the commit is in the clone already. */
  async hasRevision(revision: string, signal?: AbortSignal): Promise<boolean> {
    return revision !== '' && (await this.#objectType(revision, signal)) === 'commit';
  }

  /** True for an annotated tag, which can be signed itself. */
  async isAnnotatedTag(revision: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.#objectType(revision, signal)) === 'tag';
  }

  async #objectType(revision: string, signal: AbortSignal | undefined): Promise<string | undefined> {
    assertSafeRevision(revision);
    return this.run(['cat-file', '-t', revision], { signal, logger: silentLogger }).catch(() => undefined);
  }

  /** Checks out a revision and overwrites local changes. */
  async checkout(revision: string, options: CheckoutOptions = {}): Promise<void> {
    assertSafeRevision(revision);
    const target = revision === '' || revision === 'HEAD' ? 'origin/HEAD' : revision;
    await withContext(`failed to checkout ${target}`, this.run(['checkout', '--force', target]));
    if (this.#options.enableLfs) {
      const files = await withContext('failed to list LFS files', this.listLargeFiles());
      // The original only fetches the large files with the next fetch, when it knows the names from this checkout.
      if (files.length > 0) {
        await withContext('failed to install Git LFS', this.run(['lfs', 'install', '--local']));
        await withContext(
          'failed to checkout LFS files',
          this.runWithCredentials(['lfs', 'pull', 'origin'], { env: { GIT_LFS_SKIP_SMUDGE: '' } }),
        );
      }
    }
    const hasSubmodules = await stat(join(this.root, '.gitmodules')).then(
      () => true,
      () => false,
    );
    if (options.submodules && hasSubmodules) {
      await withContext('failed to update submodules', this.updateSubmodules());
    }
    if (options.clean || options.submodules) {
      // The second `f` also deletes nested repositories, such as submodules that were removed.
      await withContext('failed to clean', this.run(['clean', '-ffdx']));
    }
  }

  /** Brings the submodules to the commits that the checked out revision names. */
  async updateSubmodules(): Promise<void> {
    await this.runWithCredentials(['submodule', 'sync', '--recursive']);
    await this.runWithCredentials(['submodule', 'update', '--init', '--recursive']);
  }

  /** The names of all branches and tags of the remote repository, sorted. */
  async listRefs(signal?: AbortSignal): Promise<{ branches: string[]; tags: string[] }> {
    const references = await this.#references(signal);
    return {
      branches: references
        .filter(isBranch)
        .map((ref) => shortRefName(ref.name))
        .sort(),
      tags: tagNames(references).sort(),
    };
  }

  /**
   * Resolves a branch, tag, version constraint or `HEAD` to a commit id by asking the remote repository. A text that
   * may be a shortened commit id is returned as it is.
   */
  async resolveRevision(revision: string, signal?: AbortSignal): Promise<string> {
    assertResolvable(revision);
    const read = new EnvironmentReader(this.#env);
    const options = {
      attempts: read.integer('ARGOCD_GIT_ATTEMPTS_COUNT', 1, 1),
      delayMs: read.duration('ARGOCD_GIT_RETRY_DURATION', 250),
      factor: read.integer('ARGOCD_GIT_RETRY_FACTOR', 2),
      isRetryable: isTemporary,
      signal,
    };
    return retry(() => this.#resolve(revision, signal), options);
  }

  async #resolve(revision: string, signal: AbortSignal | undefined): Promise<string> {
    if (isCommitSha(revision)) return revision;
    const references = await withContext('failed to list refs', this.#references(signal));
    let name = revision === '' ? 'HEAD' : revision;
    try {
      name = maxVersion(name, tagNames(references), this.#options.tagPrefix);
    } catch {
      // Not a version: look for a reference with this name.
    }
    const isShort = isShortRef(name);
    const found = references.filter(
      (ref) => ref.name === name || (isShort && shortRefName(ref.name) === name),
    );
    const direct = found.find((ref) => 'hash' in ref);
    if (direct && 'hash' in direct) return direct.hash;
    const symbolic = found.find((ref) => 'target' in ref);
    const target = symbolic && 'target' in symbolic && references.find((ref) => ref.name === symbolic.target);
    if (target && 'hash' in target) return target.hash;
    if (isTruncatedCommitSha(name)) return name;
    throw new ArgoError('NOT_FOUND', `unable to resolve '${name}' to a commit SHA: revision not found`);
  }

  async #references(signal: AbortSignal | undefined): Promise<GitReference[]> {
    const load = async (): Promise<GitReference[]> => {
      const done = this.#options.observe?.('ls-remote', this.repoUrl);
      try {
        const release = await this.#options.listLimit?.acquire(signal);
        try {
          return await this.#listRemote(signal);
        } finally {
          release?.();
        }
      } finally {
        done?.();
      }
    };
    const { referenceCache: cache, useCachedReferences: useCache = false } = this.#options;
    if (!cache) return load();
    return cachedReferences(this.repoUrl, { cache, useCache, signal, logger: this.#logger }, load);
  }

  async #listRemote(signal: AbortSignal | undefined): Promise<GitReference[]> {
    if (isHttpUrl(this.repoUrl) || isHttpsUrl(this.repoUrl)) {
      const authorization = await this.#credentials.authorization(signal);
      const { clientCertificate } = this.#credentials;
      const { insecure = false, proxy } = this.#options;
      return listHttpReferences({
        url: this.repoUrl,
        headers: { 'user-agent': 'git/1.0', ...(authorization === undefined ? {} : { authorization }) },
        tls: await tlsSettingsFor(this.repoUrl, { insecure, clientCertificate }, this.#trust),
        ...(proxy ? { proxy } : {}),
        timeoutMs: new EnvironmentReader(this.#env).duration('ARGOCD_GIT_REQUEST_TIMEOUT', 15_000),
        signal,
      });
    }
    assertKnownScheme(this.repoUrl);
    try {
      const args = ['ls-remote', '--symref', '--', this.repoUrl];
      return parseLsRemote(await this.runWithCredentials(args, { signal, cwd: '/' }));
    } catch (error) {
      throw withKnownText(error);
    }
  }

  /** The commit id that is checked out. */
  async currentCommit(signal?: AbortSignal): Promise<string> {
    return (await this.run(['rev-parse', 'HEAD'], { signal })).trim();
  }

  /** Author, date, tags and message of a commit in the clone. */
  async revisionMetadata(revision: string, signal?: AbortSignal): Promise<RevisionMetadata> {
    assertSafeRevision(revision);
    const output = await this.run(['show', '-s', '--format=%an <%ae>%n%at%n%B', revision], { signal });
    const [, author, seconds, body] = /^([^\n]*)\n([^\n]*)\n(.*)$/s.exec(output) ?? [];
    if (author === undefined || seconds === undefined || body === undefined) {
      throw new ArgoError('GIT_FAILED', 'expected 3 segments of commit metadata');
    }
    const message = body.trim();
    const trailers = await withContext(
      `failed to interpret trailers for revision "${revision}" in repo "${sanitizeRepoUrl(this.repoUrl)}"`,
      this.run(['interpret-trailers', '--parse'], { signal, input: message }),
    );
    const references: RevisionReference[] = parseCommitReferences(trailers, this.#logger).references;
    const tags = (await this.run(['tag', '--points-at', revision], { signal })).split(/\s+/).filter(Boolean);
    return {
      author,
      date: `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}Z`,
      ...(tags.length > 0 ? { tags } : {}),
      ...(message === '' ? {} : { message }),
      ...(references.length > 0 ? { references } : {}),
    };
  }

  /**
   * The files under version control that match a pattern of `git ls-files`. With `useDoublestar` the pattern is one
   * for {@link globDoublestar}, and links to files outside of the repository are left out.
   */
  async listFiles(
    pattern: string,
    options: { useDoublestar?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<string[]> {
    if (!options.useDoublestar) {
      const output = await this.run(['ls-files', '--full-name', '-z', '--', pattern], {
        signal: options.signal,
      });
      return output.split('\0').filter((file) => file !== '');
    }
    const root = await realpath(this.root);
    const files: string[] = [];
    for (const file of globDoublestar(root, pattern)) {
      const target = await realpath(join(root, file));
      if (target === root || target.startsWith(`${root}/`)) files.push(relative(root, join(root, file)));
      else this.#logger.warn(`Absolute path for ${file} is outside of repository, ignoring it`);
    }
    return files;
  }

  /** The files that are stored with Git LFS in the checked out revision. */
  async listLargeFiles(signal?: AbortSignal): Promise<string[]> {
    return (await this.run(['lfs', 'ls-files', '-n'], { signal })).split('\n').filter((file) => file !== '');
  }

  /** The files that differ between two commits. */
  async changedFiles(from: string, to: string, signal?: AbortSignal): Promise<string[]> {
    if (from === to) return [];
    if (!isCommitSha(from) || !isCommitSha(to)) {
      throw new ArgoError('INVALID_ARGUMENT', 'invalid revision provided, must be SHA');
    }
    const range = `${from}..${to}`;
    const output = await withContext(
      `failed to diff ${range}`,
      this.run(['diff', '--name-only', range], { signal }),
    );
    return output === '' ? [] : output.split('\n');
  }

  /**
   * What `git verify-commit` or `git verify-tag` prints for a revision; `''` when it is not signed. Whether the
   * signature is good can only be seen from the text.
   */
  async verificationOutput(revision: string, signal?: AbortSignal): Promise<string> {
    assertSafeRevision(revision);
    const isTag = await this.run(['describe', '--exact-match', revision], {
      signal,
      logger: silentLogger,
    }).then(
      () => true,
      () => false,
    );
    try {
      return await this.runWithKeyring([isTag ? 'verify-tag' : 'verify-commit', revision], {
        signal,
        captureStderr: true,
        // It also fails for every commit without a signature.
        logger: silentLogger,
      });
    } catch (error) {
      if (!(error instanceof CommandError) || error.reason !== 'exit status 1') {
        this.#logger.error('error verifying commit signature', { error });
        throw new ArgoError('PERMISSION_DENIED', 'permission denied', { cause: error });
      }
      return isTag && error.output.startsWith('error:') ? '' : error.output;
    }
  }

  /**
   * The signatures of the checked out revision: of the tag when `revision` is an annotated one, else of the commit.
   * With `deep`, the commits of the history follow, up to signed commits with an `Argocd-gpg-seal:` trailer.
   */
  async listSignatures(
    revision: string,
    deep: boolean,
    signal?: AbortSignal,
  ): Promise<{ signatures: SignedRevision[]; legacyOutput: string }> {
    let name = revision;
    if (isVersionConstraint(revision)) {
      name = maxVersion(revision, tagNames(await this.#references(signal)), this.#options.tagPrefix);
    }
    const legacyOutput = await this.verificationOutput(name, signal);
    const signatures: SignedRevision[] = [];
    if (await this.isAnnotatedTag(name, signal)) {
      signatures.push(await this.#tagSignature(name, signal));
      if (!deep) return { signatures, legacyOutput };
    }
    const commit = await this.currentCommit(signal);
    const range = deep ? await this.#rangeToSeal(commit, signal) : [commit, '-1', '--'];
    const output = await this.runWithKeyring(['rev-list', SIGNATURE_FORMAT, '--no-commit-header', ...range], {
      signal,
    });
    signatures.push(...parseSignatureList(output, name));
    return { signatures, legacyOutput };
  }

  async #tagSignature(tag: string, signal: AbortSignal | undefined): Promise<SignedRevision> {
    const format = '--format=%(taggerdate)%00%(taggername) "%(taggeremail)"';
    const output = await this.run(['for-each-ref', `refs/tags/${tag}`, format], { signal });
    if (output === '') throw new ArgoError('NOT_FOUND', `no tag found: "${tag}"`);
    const [date = '', author = ''] = output.split('\0');
    let verified = '';
    let failure: unknown;
    try {
      // The status lines are written to standard error.
      verified = await this.runWithKeyring(['verify-tag', tag, '--raw'], { signal, captureStderr: true });
    } catch (error) {
      failure = error;
      verified = error instanceof CommandError ? error.output : '';
    }
    try {
      return checked({ revision: tag, ...parseTagStatus(verified, failure), date, author }, tag);
    } catch (error) {
      throw new ArgoError('GIT_FAILED', `gpg failed verifying git tag "${tag}": ${errorMessage(error)}`);
    }
  }

  /**
   * Arguments for `git rev-list` that list the history up to the commits that seal it. A seal only counts with a good
   * signature; otherwise anybody could hide unsigned commits behind one.
   */
  async #rangeToSeal(commit: string, signal: AbortSignal | undefined): Promise<string[]> {
    const output = await this.runWithKeyring(
      [
        'rev-list',
        '--pretty=format:%G?,%H',
        '--no-commit-header',
        '--grep=Argocd-gpg-seal:',
        '--regexp-ignore-case',
        commit,
      ],
      { signal },
    );
    const seals = output.split('\n').flatMap((line) => (line.startsWith('G,') ? [line.slice(2)] : []));
    if (seals.length === 0) return [commit, '--'];
    if (seals[0] === commit) return [commit, '-1', '--'];
    return ['--boundary', commit, '--not', ...seals];
  }

  /** Deletes the temporary files of killed fetches, which `git` never does and which would fill the disk. */
  async #removeOrphanedPacks(): Promise<void> {
    const directory = join(this.root, '.git', 'objects', 'pack');
    // Another process may share the directory; no fetch runs longer than twice the time limit.
    const oldest = Date.now() - 2 * execTimeouts(this.#env).timeoutMs;
    for (const name of await readdir(directory).catch(() => [])) {
      if (!/^tmp_(?:pack|idx|rev|mtimes)_/.test(name)) continue;
      const path = join(directory, name);
      try {
        const file = await stat(path);
        if (file.isFile() && file.mtimeMs < oldest) await rm(path);
      } catch (error) {
        this.#logger.warn(`git cleanup: failed to remove orphaned temp pack ${path}`, { error });
      }
    }
  }

  /** Runs a `git` command in the clone and returns its output. */
  async run(args: readonly string[], options: CommandOptions = {}): Promise<string> {
    return runCommand('git', args, {
      cwd: this.root,
      errorCode: 'GIT_FAILED',
      logger: this.#logger,
      ...execTimeouts(this.#env),
      ...options,
      env: await this.#environment(options.env ?? {}),
    });
  }

  /** Runs a `git` command that can check and make signatures. */
  runWithKeyring(args: readonly string[], options: CommandOptions = {}): Promise<string> {
    const env = { GNUPGHOME: this.#options.gpgHome ?? gpgHomeFromEnv(this.#env), LANG: 'C' };
    return this.run(args, { ...options, env });
  }

  /** Runs a `git` command that talks to the remote repository. */
  async runWithCredentials(args: readonly string[], options: CommandOptions = {}): Promise<string> {
    const credentials = await this.#credentials.environment(options.signal);
    try {
      const variables = { ...credentials.variables };
      if (isSshUrl(this.repoUrl) && variables['GIT_SSH_COMMAND'] === undefined) {
        variables['GIT_SSH_COMMAND'] = sshCommandWithoutKey(this.#options.insecure ?? false, this.#trust);
      }
      const headers = AUTH_HEADER_VARIABLES.filter((name) => variables[name] !== undefined);
      const config = headers.flatMap((name) => ['--config-env', `http.extraHeader=${name}`]);
      return await this.run([...config, ...args], { ...options, env: { ...options.env, ...variables } });
    } catch (error) {
      if (!(error instanceof CommandError) || !error.message.includes('terminal prompts disabled'))
        throw error;
      const url = sanitizeRepoUrl(this.repoUrl);
      throw new ArgoError(
        'UNAUTHENTICATED',
        `failed to authenticate to git repository "${url}": no credentials matched this URL: ${error.message}`,
        { cause: error },
      );
    } finally {
      await credentials.close();
    }
  }

  /** Tells `options.observe` about a push. */
  async observePush<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#options.observe?.('push', this.repoUrl);
    try {
      return await work();
    } finally {
      done?.();
    }
  }

  async #environment(variables: Environment): Promise<Environment> {
    const env: Record<string, string | undefined> = {
      ...this.#env,
      ...variables,
      // Keys and settings of the user that runs the server must not have an effect.
      HOME: '/dev/null',
      GIT_LFS_SKIP_SMUDGE: variables['GIT_LFS_SKIP_SMUDGE'] ?? '1',
      GIT_TERMINAL_PROMPT: 'false',
    };
    if (this.#options.builtInConfig ?? true) {
      env['GIT_CONFIG_COUNT'] = String(BUILT_IN_CONFIG.length);
      for (const [index, [key, value]] of BUILT_IN_CONFIG.entries()) {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      }
    }
    if (isHttpsUrl(this.repoUrl)) {
      const bundle = this.#options.insecure ? '' : await certificateBundleFor(this.repoUrl, this.#trust);
      if (this.#options.insecure) env['GIT_SSL_NO_VERIFY'] = 'true';
      else if (bundle !== '') env['GIT_SSL_CAINFO'] = bundle;
    }
    return withProxyEnv(env, this.#options.proxy ?? {});
  }
}

/** Version constraints may contain spaces and signs, but nothing that `git` could take for an option. */
function assertResolvable(revision: string): void {
  if (revision.startsWith('-') || /[\x00-\x1f\x7f]/.test(revision)) {
    throw new ArgoError('INVALID_ARGUMENT', `invalid revision ${JSON.stringify(revision)}`);
  }
}

/** True for errors that may be gone at the next attempt. */
const isTemporary = (error: unknown): boolean =>
  error instanceof ArgoError &&
  (error.code === 'UNAVAILABLE' || error.code === 'TIMEOUT') &&
  /EOF|connection reset|timeout|deadline exceeded|status code: (?:429|5\d\d)/i.test(error.message);

/** Git would start a helper program for any other scheme, and for `helper::address`. */
function assertKnownScheme(url: string): void {
  const [, scheme, rest] = /^([a-z][a-z0-9+.-]*):(\/\/|:)/i.exec(url) ?? [];
  if (scheme === undefined) return;
  if (rest === ':' || !['http', 'https', 'ssh', 'git', 'file'].includes(scheme.toLowerCase())) {
    throw new ArgoError('INVALID_ARGUMENT', `unsupported scheme "${scheme}"`);
  }
}

/** Gives the common failures of `git ls-remote` the short texts of the original's Git library. */
function withKnownText(error: unknown): unknown {
  if (!(error instanceof CommandError)) return error;
  const { stderr } = error;
  if (/repository not found|does not exist|not appear to be a git repository|no such repo/i.test(stderr)) {
    return new ArgoError('NOT_FOUND', 'repository not found', { cause: error });
  }
  if (/host key verification failed/i.test(stderr)) {
    return new ArgoError('UNAUTHENTICATED', 'ssh: handshake failed: knownhosts: key is unknown', {
      cause: error,
    });
  }
  if (/permission denied \(/i.test(stderr)) {
    return new ArgoError(
      'UNAUTHENTICATED',
      'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none publickey], no supported methods remain',
      { cause: error },
    );
  }
  return error;
}
