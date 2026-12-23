/** The GnuPG keyring that holds the public keys for checking the signatures of commits and tags. */

import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { GnuPGPublicKey } from '../api/types.ts';
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { runCommand } from './exec.ts';

/** Marks a keyring that was created by Argo CD, and that may be deleted by it. */
const MARKER_FILE = '.argocd-generated';

/** A key pair is needed to create the trust database; it expires and is never used. */
const KEY_RECIPE = `%no-protection
%transient-key
Key-Type: RSA
Key-Length: 2048
Key-Usage: sign
Name-Real: Anon Ymous
Name-Comment: ArgoCD key signing key
Name-Email: noreply@argoproj.io
Expire-Date: 6m
%commit
`;

const TRUST_LEVELS = { unknown: 2, never: 3, marginal: 4, full: 5, ultimate: 6 };

/** How far the owner of a key is trusted. */
export type TrustLevel = keyof typeof TRUST_LEVELS;

/** True for a trust level that `gpg` prints. */
export const isTrustLevel = (text: string): text is TrustLevel => Object.hasOwn(TRUST_LEVELS, text);

/** True for a fingerprint: 40 hexadecimal digits. */
export const isFingerprint = (text: string): boolean => /^[0-9a-fA-F]{40}$/.test(text);

/** True for a key id: 16 hexadecimal digits. */
export const isKeyId = (text: string): boolean => /^[0-9a-fA-F]{16}$/.test(text);

/** The key id of a fingerprint or key id; throws for any other text. */
export function toKeyId(key: string): string {
  if (isFingerprint(key)) return key.slice(24);
  if (isKeyId(key)) return key;
  throw new ArgoError('INVALID_ARGUMENT', `'${key}' is not a valid GnuPG key ID`);
}

/** False when signature checks are turned off with `ARGOCD_GPG_ENABLED`. */
export const isGpgEnabled = (env: Environment = process.env): boolean =>
  !['false', 'no'].includes((env['ARGOCD_GPG_ENABLED'] ?? '').toLowerCase());

/** Directory of the keyring: `ARGOCD_GNUPGHOME`, or the one of the container image. */
export const gpgHomeFromEnv = (env: Environment = process.env): string =>
  env['ARGOCD_GNUPGHOME'] || '/app/config/gpg/keys';

/** A GnuPG home directory. */
export class GpgKeyring {
  readonly home: string;
  readonly #logger: Logger;

  constructor(home: string, logger: Logger = silentLogger) {
    this.home = home;
    this.#logger = logger;
  }

  /**
   * Creates an empty keyring with a trust database. A keyring from an earlier start is deleted first, but only when
   * it was created by Argo CD.
   */
  async initialize(): Promise<void> {
    const directory = await stat(this.home);
    if (!directory.isDirectory()) {
      throw new ArgoError(
        'CONFIG_INVALID',
        `ARGOCD_GNUPGHOME ('${this.home}') does not point to a directory`,
      );
    }
    const names = await readdir(this.home);
    if (names.includes('trustdb.gpg')) {
      if (!names.includes(MARKER_FILE)) {
        throw new ArgoError(
          'CONFIG_INVALID',
          `re-initializing keyring at ${this.home} failed: refusing to remove directory ${this.home}: it's not initialized by Argo CD`,
        );
      }
      for (const name of names) await rm(join(this.home, name), { recursive: true, force: true });
    }
    await writeFile(join(this.home, MARKER_FILE), 'canary');
    await this.#gpg(['--logger-fd', '1', '--batch', '--gen-key'], KEY_RECIPE);
  }

  /** Imports all keys from armored text. Keys that are there already are left out of the result. */
  async import(keyData: string): Promise<GnuPGPublicKey[]> {
    return parseImport(await this.#gpg(['--logger-fd', '1', '--import'], keyData));
  }

  /** Imports all keys of a file, like {@link GpgKeyring.import}. */
  async importFile(file: string): Promise<GnuPGPublicKey[]> {
    return parseImport(await this.#gpg(['--logger-fd', '1', '--import', '--', file]));
  }

  /** The public keys with their data; all of them unless ids are given. */
  async list(ids: readonly string[] = []): Promise<GnuPGPublicKey[]> {
    const keys = parsePublicKeys(await this.#gpg(['--list-public-keys', ...ids.map(toKeyId)]));
    for (const key of keys) key.keyData = await this.#gpg(['-a', '--export', key.keyID]);
    return keys;
  }

  /** Deletes a public key. */
  async delete(id: string): Promise<void> {
    await this.#gpg(['--yes', '--batch', '--delete-keys', toKeyId(id)]);
  }

  /** True when the keyring also has the private key. */
  async hasSecretKey(id: string): Promise<boolean> {
    try {
      await this.#gpg(['--list-secret-keys', toKeyId(id)]);
      return true;
    } catch (error) {
      if (error instanceof ArgoError && error.message.includes('No secret key')) return false;
      throw error;
    }
  }

  /** Sets how far the owners of the keys with these fingerprints are trusted. */
  async setTrust(fingerprints: readonly string[], level: TrustLevel): Promise<void> {
    const lines = fingerprints.map((fingerprint) => `${fingerprint}:${TRUST_LEVELS[level]}\n`);
    await this.#gpg(['--import-ownertrust'], lines.join(''));
    // Otherwise the first signature check would have to do it.
    await this.#gpg(['--update-trustdb']);
  }

  /** The id of the primary key that a signing key belongs to. */
  async primaryKeyId(id: string): Promise<string> {
    const output = await this.#gpg(['--with-colons', '--list-keys', toKeyId(id)]);
    for (const line of output.split('\n')) {
      const fields = line.split(':');
      if (fields[0] === 'pub' && fields[4]) return fields[4];
    }
    throw new ArgoError('NOT_FOUND', `no primary key found in gpg output for key ${id}`);
  }

  /**
   * Makes the keyring hold exactly the keys of a directory, in which every key is a file named by its id (the mounted
   * `argocd-gpg-keys-cm`). Returns the ids that were added and removed.
   */
  async syncFrom(directory: string): Promise<{ added: string[]; removed: string[] }> {
    const configured = new Map<string, string>();
    for (const path of await readdir(directory, { recursive: true })) {
      if (isKeyId(basename(path))) configured.set(basename(path), join(directory, path));
    }
    const installed = new Set((await this.list()).map((key) => key.keyID));
    const added: string[] = [];
    const fingerprints: string[] = [];
    for (const [id, file] of configured) {
      if (installed.has(id)) continue;
      const [imported, ...others] = await this.importFile(file);
      if (!imported || others.length > 0) {
        throw new ArgoError('CONFIG_INVALID', `invalid key found in ${file}`);
      }
      const [key] = await this.list([imported.keyID]);
      if (!key?.fingerprint) {
        throw new ArgoError('INTERNAL', `could not get details of imported key ID ${imported.keyID}`);
      }
      added.push(id);
      fingerprints.push(key.fingerprint);
    }
    const removed: string[] = [];
    for (const id of installed) {
      if (configured.has(id) || (await this.hasSecretKey(id))) continue;
      await this.delete(id);
      removed.push(id);
    }
    if (fingerprints.length > 0) await this.setTrust(fingerprints, 'ultimate');
    return { added, removed };
  }

  /** Stops the agent that `gpg` starts in the background for this keyring. */
  async close(): Promise<void> {
    await this.#run('gpgconf', ['--kill', 'all']).catch(() => {});
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #gpg(args: readonly string[], input?: string): Promise<string> {
    return this.#run('gpg', ['--no-permission-warning', ...args], input);
  }

  #run(command: string, args: readonly string[], input = ''): Promise<string> {
    return runCommand(command, args, {
      input,
      logger: this.#logger,
      env: { ...process.env, GNUPGHOME: this.home, LANG: 'C.UTF-8' },
    });
  }
}

/** Reads the public keys in armored text without adding them to a keyring. */
export async function readPublicKeys(keyData: string): Promise<GnuPGPublicKey[]> {
  const keyring = new GpgKeyring(await mkdtemp(join(tmpdir(), 'gpg-verify-key-')));
  try {
    await keyring.import(keyData);
    return await keyring.list();
  } finally {
    await keyring.close();
    await rm(keyring.home, { recursive: true, force: true });
  }
}

function parseImport(output: string): GnuPGPublicKey[] {
  const keys: GnuPGPublicKey[] = [];
  for (const line of output.split('\n')) {
    const [, keyID, owner] = /^gpg: key ([A-Z0-9]+): public key "([^"]+)" imported$/.exec(line) ?? [];
    if (keyID && owner) keys.push({ keyID, owner, trust: 'unknown', subType: 'unknown' });
  }
  return keys;
}

function parsePublicKeys(output: string): GnuPGPublicKey[] {
  const keys: GnuPGPublicKey[] = [];
  const lines = output.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('pub ')) continue;
    const subType = /^pub\s+([a-zA-Z0-9]+)\s\d+-\d+-\d+\s\[[A-Z]+\]/.exec(line)?.[1];
    const fingerprint = /^\s+([0-9A-Za-z]+)\s*$/.exec(lines[index + 1] ?? '')?.[1];
    // Only the first of the user ids is of interest.
    const [, trust, owner] = /^uid\s*\[\s*([a-z]+)\s*\]\s+(.*)$/.exec(lines[index + 2] ?? '') ?? [];
    if (!subType) throw new ArgoError('INTERNAL', `invalid line: ${line}`);
    if (!fingerprint || !isFingerprint(fingerprint)) {
      throw new ArgoError('INTERNAL', 'invalid output from gpg, no key ID for primary key');
    }
    if (!trust || !owner) {
      throw new ArgoError('INTERNAL', 'invalid output from gpg, no identity for primary key');
    }
    keys.push({ keyID: toKeyId(fingerprint), fingerprint, owner, trust, subType });
  }
  return keys;
}
