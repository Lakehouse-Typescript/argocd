/** Downloaded charts and images, kept on disk so that they are not downloaded for every application. */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError } from '../errors.ts';
import { fileError, statIfExists } from '../files.ts';
import { KeyedMutex } from '../locks.ts';
import { TempPaths } from './files.ts';

/** How the directories of package caches start. */
export const PACKAGES_PREFIX = 'packages-';

/** Files of one operation. */
export interface TemporaryFiles {
  path: string;
  /** Deletes the files. */
  close(): Promise<void>;
}

/** A directory for each package that was downloaded. One operation at a time works with a package. */
export class PackageCache {
  /** Everything is in this directory. */
  readonly root: string;
  readonly #paths: TempPaths;
  readonly #maxAgeMs: number;
  readonly #locks = new KeyedMutex();

  private constructor(root: string, maxAgeMs: number) {
    this.root = root;
    this.#paths = new TempPaths(root);
    this.#maxAgeMs = maxAgeMs;
  }

  /**
   * Creates an empty cache in a directory.
   *
   * @param maxAgeMs Downloads packages again after this time; 0 keeps them.
   */
  static async create(parent: string, maxAgeMs = 0): Promise<PackageCache> {
    try {
      return new PackageCache(await mkdtemp(join(parent, PACKAGES_PREFIX)), maxAgeMs);
    } catch (error) {
      throw fileError(error);
    }
  }

  /**
   * Calls `work` with the directory of a package.
   *
   * @param download Fills an empty directory with the package when it is not there yet.
   */
  async use<T>(
    key: string,
    download: (directory: string) => Promise<void>,
    work: (directory: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const path = this.#paths.get(key);
    const run = async (): Promise<T> => {
      if (!(await this.#isUsable(path))) await this.#fill(path, download);
      return work(path);
    };
    return this.#locks.run(key, run, signal);
  }

  /** Deletes a package, so that it is downloaded again. */
  async remove(key: string, signal?: AbortSignal): Promise<void> {
    const path = this.#paths.find(key);
    if (path === undefined) return;
    await this.#locks.run(key, () => remove(path), signal);
  }

  async #isUsable(path: string): Promise<boolean> {
    const info = await statIfExists(path);
    if (!info) return false;
    if (this.#maxAgeMs === 0 || Date.now() - info.mtimeMs <= this.#maxAgeMs) return true;
    await remove(path);
    return false;
  }

  async #fill(path: string, download: (directory: string) => Promise<void>): Promise<void> {
    const files = await this.unpack(async (directory) => {
      await download(directory);
      return directory;
    });
    // The package appears under its own name only when it is complete.
    await rename(files.path, path);
  }

  /** Runs `fill` for a new directory and returns the part of it that `fill` names. Deletes it on errors. */
  async unpack(fill: (directory: string) => Promise<string>): Promise<TemporaryFiles> {
    const directory = join(this.root, randomUUID());
    try {
      await mkdir(directory, { mode: 0o700 });
      return { path: await fill(directory), close: () => remove(directory) };
    } catch (error) {
      await remove(directory);
      throw fileError(error);
    }
  }

  /** Deletes all packages. */
  async close(): Promise<void> {
    await remove(this.root);
  }
}

const remove = (path: string): Promise<void> => rm(path, { recursive: true, force: true });

/** The only entry of a directory. */
export function onlyEntry<T>(entries: readonly T[], what: string): T {
  const [entry] = entries;
  if (entry === undefined || entries.length > 1) {
    throw new ArgoError('FAILED_PRECONDITION', `expected 1 ${what}, found ${entries.length}`);
  }
  return entry;
}
