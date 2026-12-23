/** Files with secrets for the external tools, which only read them from disk. */
import { statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Shared memory keeps secrets off the disk, where the system has it. */
const secretRoot = (): string =>
  statSync('/dev/shm', { throwIfNoEntry: false })?.isDirectory() ? '/dev/shm' : tmpdir();

/** A private directory that is deleted by `close`. */
export class SecretDirectory {
  readonly path: string;

  private constructor(path: string) {
    this.path = path;
  }

  /** Creates the directory; only the own user can read it. */
  static async create(): Promise<SecretDirectory> {
    return new SecretDirectory(await mkdtemp(join(secretRoot(), 'argocd-')));
  }

  /** Writes a file and returns its path. */
  async write(name: string, content: string, mode = 0o600): Promise<string> {
    const file = join(this.path, name);
    await writeFile(file, content, { mode });
    return file;
  }

  /** Deletes the directory with all files. */
  async close(): Promise<void> {
    await rm(this.path, { recursive: true, force: true });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Quotes a word for `sh`. */
export const shellQuote = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
