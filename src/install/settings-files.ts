/** Settings that Git and GnuPG need as files. Pods get them as volumes; other processes have to write them. */
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../errors.ts';
import type { TrustPaths } from '../git/certs.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { configMapData } from '../settings/objects.ts';
import type { SettingsStore } from '../settings/settings-store.ts';

/** The directory of each ConfigMap. */
const DIRECTORIES = {
  'argocd-tls-certs-cm': 'tls',
  'argocd-ssh-known-hosts-cm': 'ssh',
  'argocd-gpg-keys-cm': 'gpg-keys',
} as const;
type ConfigMapName = keyof typeof DIRECTORIES;

const isKnown = (name: string): name is ConfigMapName => Object.hasOwn(DIRECTORIES, name);
/** Kubernetes only allows such keys; anything else must not become a path. */
const isFileName = (key: string): boolean => /^[-._a-zA-Z0-9]+$/.test(key) && key !== '.' && key !== '..';

/**
 * Keeps certificates, SSH known hosts and GnuPG keys from the ConfigMaps of Argo CD in a private directory. Changes are
 * written as soon as they are seen.
 */
export class SettingsFiles implements AsyncDisposable {
  readonly #root: string;
  readonly #logger: Logger;
  /** What is in the files now, by the name of the ConfigMap. */
  readonly #written = new Map<ConfigMapName, ReadonlyMap<string, string>>();
  #stop: () => void = () => undefined;
  #writing: Promise<void> = Promise.resolve();

  private constructor(root: string, logger: Logger) {
    this.#root = root;
    this.#logger = logger;
  }

  /** Writes the files and starts to follow the ConfigMaps. */
  static async open(
    store: Pick<SettingsStore, 'configMaps'>,
    logger: Logger = silentLogger,
  ): Promise<SettingsFiles> {
    const files = new SettingsFiles(await mkdtemp(join(tmpdir(), 'argocd-settings-')), logger);
    try {
      for (const name of [...Object.values(DIRECTORIES), 'gpg-home', 'new'])
        await mkdir(join(files.#root, name), { mode: 0o700 });
      await writeFile(files.trust.knownHostsFile, '');
      files.#stop = store.configMaps.onChange(({ before, after }) => {
        const name = nameOf(after ?? before ?? {});
        if (isKnown(name)) files.#update(name, after);
      });
      for (const name of Object.keys(DIRECTORIES))
        if (isKnown(name)) files.#update(name, store.configMaps.get(name));
      await files.#writing;
      return files;
    } catch (error) {
      await files[Symbol.asyncDispose]();
      throw error;
    }
  }

  /** Where Git finds certificates and known hosts. */
  get trust(): TrustPaths {
    return {
      tlsDirectory: join(this.#root, DIRECTORIES['argocd-tls-certs-cm']),
      knownHostsFile: join(this.#root, DIRECTORIES['argocd-ssh-known-hosts-cm'], 'ssh_known_hosts'),
    };
  }

  /** An empty directory for the keyring, and the directory with the keys for it. */
  get gpg(): { home: string; keysDirectory: string } {
    return {
      home: join(this.#root, 'gpg-home'),
      keysDirectory: join(this.#root, DIRECTORIES['argocd-gpg-keys-cm']),
    };
  }

  #update(name: ConfigMapName, object: KubernetesObject | undefined): void {
    this.#writing = this.#writing
      .then(() => this.#write(name, new Map(object ? configMapData(object) : [])))
      .catch((error: unknown) => {
        this.#logger.error(`cannot write the files of ConfigMap ${name}: ${errorMessage(error)}`);
      });
  }

  async #write(name: ConfigMapName, wanted: ReadonlyMap<string, string>): Promise<void> {
    const directory = join(this.#root, DIRECTORIES[name]);
    const current = this.#written.get(name) ?? new Map<string, string>();
    for (const [key, text] of wanted) {
      if (!isFileName(key) || current.get(key) === text) continue;
      // Nobody must see half of a file.
      const temporary = join(this.#root, 'new', key);
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, join(directory, key));
    }
    for (const key of current.keys())
      if (isFileName(key) && !wanted.has(key)) await rm(join(directory, key), { force: true });
    this.#written.set(name, wanted);
  }

  /** Stops to follow the ConfigMaps and deletes the files. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#stop();
    await this.#writing;
    await rm(this.#root, { recursive: true, force: true });
  }
}
