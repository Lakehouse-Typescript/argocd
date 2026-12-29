/** Commits generated files and notes, and pushes them; this is what the source hydrator needs. */
import { sleep } from '../async.ts';
import { ArgoError, errorMessage, withContext, wrapError } from '../errors.ts';
import type { GitClient } from './client.ts';
import { assertSafeRevision } from './revision.ts';

const NOTE_RETRY_LIMIT_MS = 5000;
const MAX_NOTE_DELAY_MS = 1000;

/** Texts of `git push` when somebody else changed the notes at the same time. */
const NOTE_CONFLICTS = [
  'fetch first',
  'reference already exists',
  'incorrect old value',
  'failed to update ref',
  'cannot lock ref',
];

/** True when pushing a note failed because of a concurrent push. */
export const isNoteConflict = (text: string): boolean => NOTE_CONFLICTS.some((part) => text.includes(part));

const isUnknownBranch = (error: unknown): boolean =>
  errorMessage(error).includes('did not match any file(s) known to git');

/** Writes to the remote repository of a {@link GitClient}. The clone must have been fetched. */
export class GitPublisher {
  readonly #client: GitClient;

  constructor(client: GitClient) {
    this.#client = client;
  }

  /** Sets the author of the commits; an empty text leaves the setting as it is. */
  async setAuthor(name: string, email: string): Promise<void> {
    const set = (key: string, value: string): Promise<string> =>
      withContext('failed to run git config', this.#client.run(['config', '--local', key, value]));
    if (name !== '') await set('user.name', name);
    if (email !== '') await set('user.email', email);
  }

  /** Checks out a branch. A branch that does not exist is created with an empty commit, and pushed. */
  async checkoutOrOrphan(branch: string, submodules: boolean): Promise<void> {
    try {
      await this.#client.checkout(branch, { submodules, clean: true });
      return;
    } catch (error) {
      if (!isUnknownBranch(error)) throw wrapError('failed to checkout branch', error);
    }
    await withContext('failed to create orphan branch', this.#client.run(['switch', '--orphan', branch]));
    await withContext(
      'failed to commit initial commit',
      this.#client.run(['commit', '--allow-empty', '-m', `Initial commit for ${branch}`]),
    );
    await withContext(
      'failed to push to branch',
      this.#client.runWithCredentials(['push', 'origin', branch]),
    );
  }

  /** Checks out a branch. A branch that does not exist is created from `base`. */
  async checkoutOrNew(branch: string, base: string, submodules: boolean): Promise<void> {
    try {
      await this.#client.checkout(branch, { submodules, clean: true });
      return;
    } catch (error) {
      if (!isUnknownBranch(error)) throw wrapError('failed to checkout branch', error);
    }
    await withContext(
      'failed to checkout sync branch',
      this.#client.checkout(base, { submodules, clean: true }),
    );
    await withContext('failed to create branch', this.#client.run(['checkout', '-b', branch]));
  }

  /** Deletes paths, also from the index; paths that do not exist are ignored. */
  async removeContents(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await withContext(
      `failed to clear paths [${paths.join(' ')}]`,
      this.#client.run(['rm', '-r', '--ignore-unmatch', '--', ...paths]),
    );
  }

  /**
   * Commits all changes. Without a signing key nothing happens when there are no changes; a signed commit is only
   * asked for when a change is expected, so then this is an error.
   */
  async commit(message: string, signingKeyId = ''): Promise<void> {
    // Replacing tracked attributes changes how Git stages existing files. A
    // plain add may reuse their cached contents depending on checkout mtimes.
    const changed = await this.#client.run(['diff', '--name-only', '--', '.gitattributes']);
    if (changed) {
      await withContext('failed to apply git attributes', this.#client.run(['add', '--renormalize', '.']));
    }
    await withContext('failed to add files', this.#client.run(['add', '.']));
    if (signingKeyId !== '') {
      const config = ['-c', `user.signingkey=${signingKeyId}`, '-c', 'commit.gpgsign=true'];
      const signed = this.#client.runWithKeyring([...config, 'commit', '-m', message]);
      await withContext('failed to create signed commit', signed);
      return;
    }
    // Asking first is safer than searching the text of the error.
    if ((await this.#client.run(['status', '--porcelain'])) === '') return;
    await withContext('failed to commit', this.#client.run(['commit', '-m', message]));
  }

  /** Pushes a branch. */
  async push(branch: string): Promise<void> {
    assertSafeRevision(branch);
    await withContext('failed to push', this.#push(branch));
  }

  #push(ref: string): Promise<string> {
    return this.#client.observePush(() => this.#client.runWithCredentials(['push', 'origin', ref]));
  }

  /** The status letter that `git log` shows for the signature of a commit, and the key id. */
  async signatureStatus(revision: string, signal?: AbortSignal): Promise<{ status: string; keyId: string }> {
    assertSafeRevision(revision);
    const output = await withContext(
      `failed to read signature status of "${revision}"`,
      this.#client.runWithKeyring(['log', '-1', '--pretty=format:%G?:%GK', revision, '--'], { signal }),
    );
    const [, status, keyId] = /^([^:]*):(.*)$/s.exec(output.trim()) ?? [];
    if (status === undefined || keyId === undefined) {
      throw new ArgoError('GIT_FAILED', `unexpected signature status output: ${JSON.stringify(output)}`);
    }
    return { status, keyId };
  }

  /** The note of a commit; throws a `NOT_FOUND` error when there is none. */
  async note(commit: string, namespace = ''): Promise<string> {
    assertSafeRevision(commit);
    const name = namespace.trim() === '' ? 'commit' : namespace;
    // Without notes on the remote side this fails, and there may still be a local one.
    await this.#client
      .runWithCredentials(['fetch', 'origin', `${notesRef(name)}:${notesRef(name)}`])
      .catch(() => {});
    try {
      return (await this.#client.run(['notes', `--ref=${name}`, 'show', commit])).trim();
    } catch (error) {
      if (!errorMessage(error).includes('no note found')) throw wrapError('failed to get commit note', error);
      throw new ArgoError('NOT_FOUND', 'failed to get commit note: no note found', { cause: error });
    }
  }

  /** Adds a note to a commit and pushes it; tries again when somebody else pushes notes at the same time. */
  async addNote(commit: string, namespace: string, note: string): Promise<void> {
    assertSafeRevision(commit);
    const name = namespace === '' ? 'commit' : namespace;
    const ref = notesRef(name);
    const deadline = Date.now() + NOTE_RETRY_LIMIT_MS;
    let delay = 50;
    for (let attempt = 1; ; attempt++) {
      // Fails when there are no notes yet.
      await this.#client.runWithCredentials(['fetch', 'origin', `+${ref}:${ref}`]).catch(() => {});
      await withContext(
        'failed to add note',
        this.#client.run(['notes', `--ref=${name}`, 'add', '-f', '-m', note, commit]),
      );
      try {
        await this.#push(ref);
        return;
      } catch (error) {
        if (!isNoteConflict(errorMessage(error))) throw wrapError('failed to push note', error);
        // Random pauses keep several writers from colliding again and again.
        const pause = delay * (0.5 + Math.random());
        if (Date.now() + pause > deadline) {
          throw wrapError(`failed to push note after ${attempt} attempts`, error);
        }
        await sleep(pause);
      }
      delay = Math.min(delay * 1.5, MAX_NOTE_DELAY_MS);
    }
  }

  /** True when a file is new or differs from the index. */
  async hasFileChanged(file: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.#client.run(['ls-files', '--error-unmatch', '--', file], { signal });
    } catch {
      return true;
    }
    try {
      await this.#client.run(['diff', '--quiet', '--', file], { signal });
      return false;
    } catch (error) {
      if (errorMessage(error).includes('exit status 1')) return true;
      throw wrapError('git diff failed', error);
    }
  }
}

const notesRef = (namespace: string): string => `refs/notes/${namespace}`;
