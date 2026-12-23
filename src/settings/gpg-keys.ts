/** The GnuPG public keys that commits may be signed with. */
import type { GnuPGPublicKey } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { readPublicKeys, toKeyId } from '../git/gpg.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { SettingsManager } from './manager.ts';
import { configMapData, type Data } from './objects.ts';
import { wrapCause } from './status-error.ts';

const CONFIG_MAP = 'argocd-gpg-keys-cm';

/** Reads the keys from memory and stores them in a ConfigMap. */
export class GpgKeys {
  readonly #settings: SettingsManager;

  constructor(settings: SettingsManager) {
    this.#settings = settings;
  }

  #data(): Data {
    try {
      return configMapData(this.#settings.store.getConfigMap(CONFIG_MAP));
    } catch (error) {
      throw wrapCause('error getting GPG keys configmap', error);
    }
  }

  /** All keys by key id. Throws when one of them is broken. */
  async list(): Promise<Map<string, GnuPGPublicKey>> {
    const keys = new Map<string, GnuPGPublicKey>();
    for (const [name, keyData] of this.#data()) {
      const id = within(`error validating key ID ${quote(name)} in GPG keys configmap`, () => toKeyId(name));
      const key = await readKey(keyData).catch((error: unknown) => {
        throw wrapCause(`error parsing GPG key for entry ${quote(id)}`, error);
      });
      if (key.keyID !== id)
        throw new ArgoError(
          'CONFIG_INVALID',
          `key parsed for entry with key ID '${id}' had different key ID '${key.keyID}'`,
        );
      keys.set(id, { ...key, keyData });
    }
    return keys;
  }

  /** Stores all keys in armored text. Returns the new ones, and the ids of those that were there already. */
  async add(
    keyData: string,
    signal?: AbortSignal,
  ): Promise<{ added: Map<string, GnuPGPublicKey>; skipped: string[] }> {
    const keys = await readPublicKeys(keyData).catch((error: unknown) => {
      throw wrapCause('error validating PGP keys from input', error);
    });
    const known = this.#data();
    const added = new Map(keys.filter(({ keyID }) => !known.has(keyID)).map((key) => [key.keyID, key]));
    const skipped = keys.map(({ keyID }) => keyID).filter((id) => known.has(id));
    await this.#save(new Map([...added].map(([id, key]) => [id, key.keyData ?? ''])), signal);
    return { added, skipped };
  }

  /** Forgets a key. Throws NOT_FOUND. */
  async delete(keyId: string, signal?: AbortSignal): Promise<void> {
    if (!this.#data().has(keyId)) throw new ArgoError('NOT_FOUND', `no such key configured: ${keyId}`);
    await this.#save(new Map([[keyId, undefined]]), signal);
  }

  async #save(changes: ReadonlyMap<string, string | undefined>, signal?: AbortSignal): Promise<void> {
    try {
      await this.#settings.updateConfigMap(CONFIG_MAP, changes, signal);
    } catch (error) {
      throw wrapCause('error saving GPG public key data', error);
    }
  }
}

function within<T>(what: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw wrapCause(what, error);
  }
}

async function readKey(keyData: string): Promise<GnuPGPublicKey> {
  const keys = await readPublicKeys(keyData).catch((error: unknown) => {
    throw wrapCause('error validating PGP key', error);
  });
  const [key] = keys;
  if (key === undefined || keys.length > 1)
    throw new ArgoError('CONFIG_INVALID', 'more than one key found in input data');
  return key;
}
