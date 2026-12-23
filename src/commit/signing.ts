/** Signs hydrated commits with a GnuPG key, which is imported into a keyring when the server starts. */
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgoError, withContext } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { runCommand } from '../git/exec.ts';
import { GpgKeyring } from '../git/gpg.ts';
import { SecretDirectory } from '../git/temp.ts';
import type { Logger } from '../log.ts';
import { fileErrorText } from '../repo/files.ts';

/**
 * Lets the agent keep a passphrase it was given, for a year. That is longer than a server runs, and after a restart
 * the agent gets the passphrase again.
 */
const AGENT_CONFIG = `allow-preset-passphrase
default-cache-ttl 31536000
max-cache-ttl 31536000
`;

/** Where the private key for commits comes from. */
export interface SigningKeyOptions {
  /** File with the private key. */
  keyFile: string;
  /** File with the passphrase of a protected key; line breaks at its end do not count. */
  passphraseFile?: string;
  /** Directory of the keyring. It must exist and be empty, or have been made by Argo CD. */
  gpgHome: string;
}

/** The key that signs the commits. */
export interface SigningKey {
  /** The last 16 digits of the fingerprint. */
  readonly id: string;
  readonly fingerprint: string;
  /** The ids of the key and its subkeys that can sign; `gpg` chooses one of them. */
  readonly signingIds: readonly string[];
}

/** Whether a signature, whose key id or fingerprint Git reports, was made with the key. */
export function isSignedWith(key: SigningKey, id: string): boolean {
  const actual = id.trim().toUpperCase();
  return actual !== '' && key.signingIds.some((signingId) => actual.endsWith(signingId.toUpperCase()));
}

/**
 * Creates a keyring with the private key and hands the passphrase to the agent, so that Git can sign without asking.
 * Fails when anything is wrong with the key: commits must not silently stay unsigned. Close the keyring to stop the
 * agent.
 */
export async function importSigningKey(
  options: SigningKeyOptions,
  env: Environment,
  logger: Logger,
): Promise<{ key: SigningKey; keyring: GpgKeyring }> {
  const { keyFile, passphraseFile, gpgHome } = options;
  const keyring = new GpgKeyring(gpgHome, logger);
  const gpg = new Gpg(gpgHome, env, logger);
  try {
    await withContext('failed to initialize GnuPG home', keyring.initialize());
    await withContext(
      'failed to configure gpg-agent',
      writeFile(join(gpgHome, 'gpg-agent.conf'), AGENT_CONFIG, { mode: 0o600 }),
    );
    if ((await readSecret('signing key', keyFile)).trim() === '') {
      throw new ArgoError('CONFIG_INVALID', `signing key file ${keyFile} is empty`);
    }
    const passphrase = passphraseFile
      ? (await readSecret('signing key passphrase', passphraseFile)).replace(/[\r\n]+$/, '')
      : '';
    const key = await withContext('failed to import signing key', gpg.importKey(keyFile, passphrase));
    if (passphrase !== '') {
      await withContext(
        'failed to preset signing passphrase',
        gpg.presetPassphrase(key.fingerprint, passphrase),
      );
    }
    return { key, keyring };
  } catch (error) {
    await keyring.close();
    throw error;
  }
}

async function readSecret(name: string, file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `failed to read ${name} from ${file}: ${fileErrorText(error)}`, {
      cause: error,
    });
  }
}

/** The commands that work with the private key. */
class Gpg {
  readonly #env: Environment;
  readonly #logger: Logger;

  constructor(home: string, env: Environment, logger: Logger) {
    this.#env = { ...env, GNUPGHOME: home, LANG: 'C.UTF-8' };
    this.#logger = logger;
  }

  async importKey(file: string, passphrase: string): Promise<SigningKey> {
    const secrets = await SecretDirectory.create();
    let output: string;
    try {
      const args = ['--batch', '--pinentry-mode', 'loopback', '--status-fd', '1'];
      // An argument with the passphrase could be seen by other processes.
      if (passphrase !== '') args.push('--passphrase-file', await secrets.write('passphrase', passphrase));
      output = await withContext(
        'failed to import signing key',
        this.#gpg([...args, '--import', '--', file]),
      );
    } finally {
      await secrets.close();
    }
    const fingerprint = importedFingerprint(output);
    return { id: fingerprint.slice(-16), fingerprint, signingIds: await this.#signingIds(fingerprint) };
  }

  async #signingIds(fingerprint: string): Promise<string[]> {
    // Also rejects a public key, for which `gpg` reports a successful import too.
    const listing = await withContext(
      `imported key ${fingerprint} is not a secret key`,
      this.#gpg(['--with-colons', '--list-secret-keys', fingerprint]),
    );
    const ids = parseSigningIds(listing);
    if (!ids) {
      throw new ArgoError(
        'CONFIG_INVALID',
        `imported key ${fingerprint} does not contain secret material — provide the private key, not the public one`,
      );
    }
    if (ids.length > 0) return ids;
    throw new ArgoError('CONFIG_INVALID', `imported key ${fingerprint} has no signing-capable (sub)key`);
  }

  /** Gives the agent the passphrase for the key and its subkeys that can sign. */
  async presetPassphrase(fingerprint: string, passphrase: string): Promise<void> {
    const directory = await withContext(
      'failed to locate gnupg libexec dir',
      this.#run('gpgconf', ['--list-dirs', 'libexecdir']),
    );
    const program = join(directory.trim(), 'gpg-preset-passphrase');
    try {
      await access(program);
    } catch (error) {
      const text = `gpg-preset-passphrase not found at ${program} (is the gpg-agent package installed?)`;
      throw new ArgoError('CONFIG_INVALID', `${text}: ${fileErrorText(error)}`, { cause: error });
    }
    const grips = parseSigningKeygrips(
      await withContext(
        `failed to list keygrips for ${fingerprint}`,
        this.#gpg(['--with-colons', '--with-keygrip', '--list-secret-keys', fingerprint]),
      ),
    );
    if (grips.length === 0) {
      throw new ArgoError('CONFIG_INVALID', `no signing-capable keygrip found for ${fingerprint}`);
    }
    // The import may have started the agent before it could read its configuration.
    for (const command of ['--launch', '--reload']) {
      await withContext(`gpgconf ${command} gpg-agent failed`, this.#run('gpgconf', [command, 'gpg-agent']));
    }
    for (const grip of grips) {
      const preset = this.#run(program, ['--preset', grip], passphrase);
      await withContext(`failed to preset passphrase for keygrip ${grip}`, preset);
    }
  }

  #gpg(args: readonly string[]): Promise<string> {
    return this.#run('gpg', ['--no-permission-warning', ...args]);
  }

  #run(command: string, args: readonly string[], input = ''): Promise<string> {
    return runCommand(command, args, { input, env: this.#env, logger: this.#logger });
  }
}

/** Finds the fingerprint in the status lines of `gpg --import`. */
export function importedFingerprint(output: string): string {
  for (const line of output.split('\n')) {
    const [prefix, status, , fingerprint] = line.split(/\s+/);
    if (prefix === '[GNUPG:]' && status === 'IMPORT_OK' && fingerprint?.length === 40) return fingerprint;
  }
  throw new ArgoError(
    'CONFIG_INVALID',
    'could not determine fingerprint from gpg import output (no IMPORT_OK status with a 40-char fingerprint)',
  );
}

/** Capabilities of a key record in the output of `gpg --with-colons`; a small `s` stands for signing. */
const canSign = (fields: readonly string[]): boolean => fields[11]?.includes('s') === true;

/** The ids of the keys that can sign in a list of secret keys, or `undefined` when there is no secret key. */
export function parseSigningIds(listing: string): string[] | undefined {
  const ids: string[] = [];
  let hasSecretKey = false;
  for (const line of listing.split('\n')) {
    const fields = line.split(':');
    const [type, , , , id] = fields;
    if (fields.length < 12 || (type !== 'sec' && type !== 'ssb')) continue;
    if (type === 'sec') hasSecretKey = true;
    if (id && canSign(fields)) ids.push(id);
  }
  return hasSecretKey ? ids : undefined;
}

/** The keygrips, under which the agent knows the keys that can sign. They follow the record of their key. */
export function parseSigningKeygrips(listing: string): string[] {
  const grips: string[] = [];
  let isSigningKey = false;
  for (const line of listing.split('\n')) {
    const fields = line.split(':');
    const [type] = fields;
    if (type === 'sec' || type === 'ssb') isSigningKey = canSign(fields);
    if (type !== 'grp') continue;
    if (isSigningKey && fields[9]) grips.push(fields[9]);
    isSigningKey = false;
  }
  return grips;
}
