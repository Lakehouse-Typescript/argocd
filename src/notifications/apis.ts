/** The settings of all namespaces, ready to send notifications with. */
import type { ResourceStore, StoreChange, StoredObject } from '../application/store.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { NotificationsApi, type NotificationsApiOptions } from './api.ts';
import type { SettingsSource } from './config.ts';

/** A ConfigMap or a Secret with settings. The values of a Secret are decoded. */
export interface SettingsObject extends StoredObject {
  data: ReadonlyMap<string, string>;
}

/** Options of {@link NotificationsApis}. */
export interface NotificationsApisOptions extends NotificationsApiOptions {
  /** Namespace of Argo CD, whose settings count for all applications. */
  namespace: string;
  configMapName: string;
  secretName: string;
  configMaps: ResourceStore<SettingsObject>;
  secrets: ResourceStore<SettingsObject>;
}

/** Keeps a {@link NotificationsApi} for every namespace until its settings change. */
export class NotificationsApis {
  readonly #options: NotificationsApisOptions;
  readonly #apis = new Map<string, NotificationsApi>();

  constructor(options: NotificationsApisOptions) {
    this.#options = options;
    options.configMaps.onChange((change) => this.#forget(change));
    options.secrets.onChange((change) => this.#forget(change));
  }

  /**
   * The settings that count for a namespace: its own and those of Argo CD. Settings that are not valid are logged and
   * left out, and `error` tells about them.
   */
  forNamespace(namespace: string): { apis: NotificationsApi[]; error?: ArgoError } {
    const { logger } = this.#options;
    const apis: NotificationsApi[] = [];
    const errors: string[] = [];
    for (const name of new Set([namespace, this.#options.namespace])) {
      try {
        apis.push(this.#apiOf(name));
      } catch (error) {
        logger.error(`error getting api from namespace: ${name} error: ${errorMessage(error)}`);
        errors.push(errorMessage(error));
      }
    }
    if (errors.length === 0) return { apis };
    return { apis, error: new ArgoError('CONFIG_INVALID', `errors getting apis: [${errors.join(' ')}]`) };
  }

  #apiOf(namespace: string): NotificationsApi {
    const known = this.#apis.get(namespace);
    if (known) return known;
    const { configMaps, configMapName, secrets, secretName } = this.#options;
    const configMap = settingsOf(configMaps.get(`${namespace}/${configMapName}`));
    const secret = settingsOf(secrets.get(`${namespace}/${secretName}`));
    const api = new NotificationsApi(configMap, secret, this.#options);
    this.#apis.set(namespace, api);
    return api;
  }

  #forget({ before, after }: StoreChange<SettingsObject>): void {
    const { name, namespace = '' } = (after ?? before)?.metadata ?? {};
    this.#apis.delete(namespace);
    this.#options.logger.info(
      `invalidated cache for resource in namespace: ${namespace} with the name: ${name}`,
    );
  }
}

/** A missing object counts as empty and has no namespace. */
const settingsOf = (object: SettingsObject | undefined): SettingsSource => ({
  namespace: object?.metadata.namespace ?? '',
  data: object?.data ?? new Map(),
});
