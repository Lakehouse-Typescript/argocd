/** The settings of Argo CD from `argocd-cm` and `argocd-secret`. */
import { isDeepStrictEqual } from 'node:util';
import type { HelmOptions, KustomizeOptions, LabelSelector } from '../api/types.ts';
import { retry } from '../async.ts';
import type { RespectRbac } from '../cluster/cache.ts';
import type { ResourceOverrides } from '../diff/ignore.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import { isLabelKey } from '../kube/selector.ts';
import { type KubernetesObject, labelsOf, nameOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { GlobalProjectSettings } from '../project/app-project.ts';
import { type Account, accountChanges, parseAccounts } from './accounts.ts';
import { decodeYaml, list, mapOf, parseBool, parseInteger, struct, text } from './go-decode.ts';
import { COMMIT_MESSAGE_TEMPLATE, README_TEMPLATE } from './hydrator-templates.ts';
import { type KeyPair, parseKeyPair } from './key-pair.ts';
import type { ObjectSource } from './object-source.ts';
import type { ObjectChange } from './object-store.ts';
import {
  configMapData,
  type Data,
  type SecretChanges,
  secretBytes,
  secretData,
  withConfigMapChanges,
  withSecretData,
} from './objects.ts';
import {
  ignoreResourceUpdatesOverrides,
  parseCompareOptions,
  parseResourceOverrides,
  type ResourceCompareOptions,
} from './resource-overrides.ts';
import { parseResourcesFilter, type ResourcesFilter } from './resources-filter.ts';
import { parseDownloads, passwordPatternOf, ServerSettings } from './server-settings.ts';
import {
  isMainConfigMap,
  newObject,
  SECRET_TYPE_LABEL,
  SettingsStore,
  type StoreOptions,
} from './settings-store.ts';
import { StatusError } from './status-error.ts';
import { parseSimpleDuration } from './time.ts';
import { parseHelmSettings, parseKustomizeSettings } from './tools.ts';

/** Name of the ConfigMap with most settings. */
export const CONFIG_MAP = 'argocd-cm';
/** Name of the secret with accounts, the key of the server and other secrets that settings refer to. */
export const SECRET = 'argocd-secret';
/** Name of the secret with a certificate for the API server that Argo CD does not manage. */
const TLS_SECRET = 'argocd-server-tls';

const MEBIBYTE = 1024 * 1024;
const FILTER_KEYS = ['resource.exclusions', 'resource.inclusions', 'resource.selectors'];

/** A link that the UI shows for an application, a project or a resource. */
export interface DeepLink {
  /** Template of the address. */
  readonly url: string;
  readonly title: string;
  readonly description?: string;
  readonly iconClass?: string;
  /** Expression that decides whether to show the link. */
  readonly condition?: string;
}

/** Whether visitors of the UI are counted. */
export interface GoogleAnalytics {
  readonly trackingID: string;
  readonly anonymizeUsers: boolean;
}

/** Where users get help. */
export interface Help {
  readonly chatUrl: string;
  readonly chatText: string;
  readonly binaryUrls: ReadonlyMap<string, string>;
}

const DEEP_LINKS = list(
  struct('settings.DeepLink', { url: text, title: text, description: text, 'icon.class': text, if: text }),
);

const GLOBAL_PROJECTS = list(
  struct('settings.GlobalProjectSettings', {
    projectName: text,
    labelSelector: struct('v1.LabelSelector', {
      matchLabels: mapOf(text),
      matchExpressions: list(
        struct('v1.LabelSelectorRequirement', { key: text, operator: text, values: list(text) }),
      ),
    }),
  }),
);

/** Remembers the result until the data changes, or only some values of it. */
function cached<T>(compute: (data: Data) => T, keys?: readonly string[]): (data: Data) => T {
  let last: { readonly data: Data; readonly value: T } | undefined;
  return (data) => {
    if (last && (last.data === data || keys?.every((key) => last?.data.get(key) === data.get(key))))
      return last.value;
    last = { data, value: compute(data) };
    return last.value;
  };
}

/** The items of a list with commas; spaces do not count. */
const itemsOf = (value: string | undefined): string[] => (value ? value.replaceAll(' ', '').split(',') : []);

/**
 * Answers from memory and always has the latest settings. Getters throw CONFIG_INVALID for settings that cannot be
 * read and NOT_FOUND when `argocd-cm` is missing; those that say nothing about it fall back to the default.
 */
export class SettingsManager implements AsyncDisposable {
  /** The ConfigMaps and secrets themselves. */
  readonly store: SettingsStore;
  readonly #logger: Logger;
  readonly #startedAt = Date.now();
  readonly #certificates = new WeakMap<KubernetesObject, { readonly pair: KeyPair | undefined }>();
  readonly #overrides: (data: Data) => ResourceOverrides;
  readonly #updateOverrides: (data: Data) => ResourceOverrides;
  readonly #resourcesFilter = cached(parseResourcesFilter, FILTER_KEYS);
  readonly #compareOptions = cached(parseCompareOptions);
  readonly #kustomize = cached(parseKustomizeSettings);
  #data: { readonly from: KubernetesObject; readonly data: Data } | undefined;
  #serverSettings:
    | { readonly data: Data; readonly secrets: readonly KubernetesObject[]; readonly value: ServerSettings }
    | undefined;

  /** The manager closes the store. */
  constructor(store: SettingsStore, logger: Logger = silentLogger) {
    this.store = store;
    this.#logger = logger;
    this.#overrides = cached((data) => parseResourceOverrides(data, logger));
    this.#updateOverrides = cached((data) => {
      const options = decode('failed to get compare options: ', () => this.#compareOptions(data));
      const overrides = decode('failed to get resource overrides: ', () => this.#overrides(data));
      return ignoreResourceUpdatesOverrides(overrides, options);
    });
  }

  /** Reads all settings from the cluster and follows their changes until the manager is closed. */
  static async open(source: ObjectSource, options: StoreOptions = {}): Promise<SettingsManager> {
    return new SettingsManager(await SettingsStore.open(source, options), options.logger);
  }

  /** Stops following the settings. */
  close(): Promise<void> {
    return this.store.close();
  }

  /** The same as {@link close}. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** The namespace of Argo CD. */
  getNamespace(): string {
    return this.store.namespace;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reading argocd-cm

  /** Data of `argocd-cm`. The map is the same one until the ConfigMap changes. */
  #config(context?: string): Data {
    try {
      const from = this.store.getConfigMap(CONFIG_MAP);
      if (this.#data?.from !== from) this.#data = { from, data: configMapData(from) };
      return this.#data.data;
    } catch (error) {
      if (context === undefined || !(error instanceof ArgoError)) throw error;
      throw new ArgoError(error.code, `${context}: ${error.message}`, { cause: error });
    }
  }

  /** The same for settings with a default that is good enough while `argocd-cm` is missing. */
  #configOrNothing(): Data {
    try {
      return this.#config();
    } catch (error) {
      this.#logger.error(`failed getting configmap: ${errorMessage(error)}`);
      return new Map();
    }
  }

  #flag(key: string, fallback: boolean, context?: string): boolean {
    const value = this.#config(context).get(key) ?? '';
    return value === '' ? fallback : parseBool(value);
  }

  /** Reads a number or duration; the default when it is missing or broken. */
  #tolerant(key: string, fallback: number, parse: (value: string) => number): number {
    const value = this.#configOrNothing().get(key) ?? '';
    if (value === '') return fallback;
    try {
      return parse(value);
    } catch (error) {
      this.#logger.warn(`Failed to parse '${key}' key: ${errorMessage(error)}`);
      return fallback;
    }
  }

  /** The label that names the application of a resource. */
  getAppInstanceLabelKey(): string {
    return this.#config().get('application.instanceLabelKey') || 'app.kubernetes.io/instance';
  }

  /** How resources refer to their application: `annotation`, `label` or `annotation+label`. */
  getTrackingMethod(): string {
    return this.#config().get('application.resourceTrackingMethod') || 'annotation';
  }

  /** Tells several installations of Argo CD apart that manage the same cluster. Empty when not set. */
  getInstallationId(): string {
    return this.#config().get('installationID') ?? '';
  }

  /** Health checks, actions and ignored fields by `group/kind`, or by the kind alone for the core group. */
  getResourceOverrides(): ResourceOverrides {
    return this.#overrides(this.#config('error retrieving config map'));
  }

  /** The overrides that decide whether a changed live object needs a refresh. */
  getIgnoreResourceUpdatesOverrides(): ResourceOverrides {
    return this.#updateOverrides(this.#config('failed to get compare options'));
  }

  /** False when every change of a live object causes a refresh. */
  isIgnoreResourceUpdatesEnabled(): boolean {
    return this.#flag('resource.ignoreResourceUpdatesEnabled', true, 'error retrieving config map');
  }

  /** Which resources are ignored altogether. The filter is the same one until its settings change. */
  getResourcesFilter(): ResourcesFilter {
    return this.#resourcesFilter(this.#config('error retrieving argocd-cm'));
  }

  /** How live objects are compared. */
  getResourceCompareOptions(): ResourceCompareOptions {
    return this.#compareOptions(this.#config());
  }

  /** Which kinds of sources may be rendered, by type. */
  getEnabledSourceTypes(): Record<string, boolean> {
    const data = this.#config('failed to get argo-cd config map');
    const isEnabled = (key: string): boolean => ['', 'true'].includes(data.get(key) ?? '');
    return {
      Kustomize: isEnabled('kustomize.enable'),
      Helm: isEnabled('helm.enable'),
      Directory: isEnabled('jsonnet.enable'),
      Plugin: true,
    };
  }

  /** Build options and the installed versions of Kustomize. */
  getKustomizeSettings(): KustomizeOptions {
    return this.#kustomize(this.#config('error retrieving argocd-cm'));
  }

  /** From where Helm may download values files. */
  getHelmSettings(): HelmOptions {
    return parseHelmSettings(this.#config('failed to get argo-cd config map'));
  }

  /** The regular expression that new passwords must match. */
  getPasswordPattern(): string {
    return passwordPatternOf(this.#config());
  }

  /** True when permission to `update` or `delete` an application does not include its resources. */
  isApplicationFineGrainedRbacInheritanceDisabled(): boolean {
    return this.#flag('server.rbac.disableApplicationFineGrainedRBACInheritance', true);
  }

  /** True when a rollback needs its own permission. */
  isRbacRollbackEnforced(): boolean {
    return this.#flag('server.rbac.rollback.enforce.enable', false);
  }

  /** True when a sync to another revision needs permission to override. */
  isOverridePrivilegeRequiredForRevisionSync(): boolean {
    const key = 'application.sync.requireOverridePrivilegeForRevisionSync';
    const value = this.#config().get(key) ?? '';
    if (value === '') return false;
    try {
      return parseBool(value);
    } catch (error) {
      const reason = `error parsing ${key} value: ${errorMessage(error)}, expected true or false`;
      throw new ArgoError('CONFIG_INVALID', reason, { cause: error });
    }
  }

  /** The most pods whose logs are shown at once. */
  getMaxPodLogsToRender(): number {
    return parseInteger(this.#config().get('server.maxPodLogsToRender') || '10');
  }

  /** Links that the UI shows. */
  getDeepLinks(type: 'application' | 'project' | 'resource'): DeepLink[] {
    const yaml = this.#config('error retrieving argocd-cm').get(`${type}.links`) ?? '';
    const links = decode('error unmarshalling deep links ', () => decodeYaml(yaml, DEEP_LINKS) ?? []);
    return links.map(({ url = '', title = '', description, 'icon.class': iconClass, if: condition }) => ({
      url,
      title,
      ...(description !== undefined && { description }),
      ...(iconClass !== undefined && { iconClass }),
      ...(condition !== undefined && { condition }),
    }));
  }

  /** True when the manifests of live objects are kept compressed. */
  isManifestCompressionEnabled(): boolean {
    return this.#flag('resource.manifest.compression.enabled', false, 'error retrieving config map');
  }

  /** Where the manifests of live objects are kept; empty for the default. */
  getManifestStorage(): string {
    return this.#config('error retrieving config map').get('resource.manifest.storage') ?? '';
  }

  /** How the manifests of live objects are compressed; empty for the default. */
  getManifestCompression(): string {
    return this.#config('error retrieving config map').get('resource.manifest.compression') ?? '';
  }

  /** What to do about resources that Argo CD's account cannot list. */
  getRespectRbac(): RespectRbac {
    const value = this.#config().get('resource.respectRBAC') ?? '';
    if (value === '' || value === 'normal' || value === 'strict') return value || 'disabled';
    throw new ArgoError('CONFIG_INVALID', `invalid value for resource.respectRBAC: ${value}`);
  }

  /** Template for the message of commits with rendered manifests. */
  getSourceHydratorCommitMessageTemplate(): string {
    return this.#config().get('sourceHydrator.commitMessageTemplate') || COMMIT_MESSAGE_TEMPLATE;
  }

  /** Template for the README next to rendered manifests. */
  getHydratorReadmeTemplate(): string {
    return this.#config().get('sourceHydrator.readmeMessageTemplate') || README_TEMPLATE;
  }

  /** Author of commits with rendered manifests; empty for the default. */
  getCommitAuthorName(): string {
    return this.#config().get('commit.author.name') ?? '';
  }

  /** Mail address of that author; empty for the default. */
  getCommitAuthorEmail(): string {
    return this.#config().get('commit.author.email') ?? '';
  }

  /** Whether visitors of the UI are counted. */
  getGoogleAnalytics(): GoogleAnalytics {
    const data = this.#config('error retrieving config map');
    return {
      trackingID: data.get('ga.trackingid') ?? '',
      anonymizeUsers: data.get('ga.anonymizeusers') !== 'false',
    };
  }

  /** Where users get help. */
  getHelp(): Help {
    const data = this.#config('error retrieving config map');
    const chatUrl = data.get('help.chatUrl');
    return {
      chatUrl: chatUrl ?? '',
      chatText: chatUrl === undefined ? '' : (data.get('help.chatText') ?? 'Chat now!'),
      binaryUrls: parseDownloads(data),
    };
  }

  /** Projects that others inherit from. */
  getGlobalProjectsSettings(): GlobalProjectSettings[] {
    const yaml = this.#config('error retrieving argocd-cm').get('globalProjects') ?? '';
    const settings = decode(
      'error unmarshalling global project settings: ',
      () => decodeYaml(yaml, GLOBAL_PROJECTS) ?? [],
    );
    return settings.map(({ projectName = '', labelSelector: { matchLabels, matchExpressions } = {} }) => ({
      projectName,
      labelSelector: {
        ...(matchLabels && { matchLabels: Object.fromEntries(matchLabels) }),
        ...(matchExpressions && {
          matchExpressions: matchExpressions.map(({ key = '', operator = '', values }) => ({
            key,
            operator,
            ...(values && { values }),
          })),
        }),
      } as LabelSelector,
    }));
  }

  /** Labels of resources that the UI shows. */
  getResourceCustomLabels(): string[] {
    const value = this.#config('failed getting configmap').get('resource.customLabels') ?? '';
    return value === '' ? [] : value.split(',');
  }

  /** Label keys, also with wildcards, that events of an application carry. */
  getIncludeEventLabelKeys(): string[] {
    return itemsOf(this.#configOrNothing().get('resource.includeEventLabelKeys'));
  }

  /** Label keys that events of an application never carry. */
  getExcludeEventLabelKeys(): string[] {
    return itemsOf(this.#configOrNothing().get('resource.excludeEventLabelKeys'));
  }

  /** Annotations of secrets whose values are not shown. */
  getSensitiveAnnotations(): string[] {
    return [...new Set(itemsOf(this.#configOrNothing().get('resource.sensitive.mask.annotations')))];
  }

  /** Labels of nodes that the UI shows. */
  getAllowedNodeLabels(): string[] {
    return itemsOf(this.#configOrNothing().get('application.allowedNodeLabels')).filter((key) => {
      const isValid = isLabelKey(key);
      if (!isValid) this.#logger.warn(`Invalid node label key '${key}' in configmap`);
      return isValid;
    });
  }

  /** The largest webhook event that is read, in bytes. */
  getMaxWebhookPayloadSize(): number {
    return this.#tolerant(
      'webhook.maxPayloadSizeMB',
      50 * MEBIBYTE,
      (value) => parseInteger(value) * MEBIBYTE,
    );
  }

  /** The longest time that a refresh after a webhook event is put off, in milliseconds. 0 turns it off. */
  getWebhookRefreshJitterMs(): number {
    return this.#tolerant('webhook.refresh.jitter', 0, parseSimpleDuration);
  }

  /** How many applications a webhook event must concern before refreshes are put off. */
  getWebhookRefreshJitterThreshold(): number {
    const key = 'webhook.refresh.jitter.threshold';
    const threshold = this.#tolerant(key, 10, (value) => parseInteger(value, 'Atoi'));
    if (threshold >= 0) return threshold;
    this.#logger.warn(`Invalid '${key}' value ${threshold}, must be >= 0, using default 10`);
    return 10;
  }

  /** True when a sync uses a service account of the project instead of the controller's own. */
  isImpersonationEnabled(): boolean {
    const key = 'application.sync.impersonation.enabled';
    return this.#config(`error checking ${key} property in configmap`).get(key) === 'true';
  }

  /** True when a sync must fail if no service account of the project matches. */
  isImpersonationEnforced(): boolean {
    const key = 'application.sync.impersonation.enforced';
    return this.#config(`error checking ${key} property in configmap`).get(key) !== 'false';
  }

  /** False when the cluster that Argo CD runs in is not a destination. */
  isInClusterEnabled(): boolean {
    return this.#configOrNothing().get('cluster.inClusterEnabled') !== 'false';
  }

  // -------------------------------------------------------------------------------------------------------------
  // Settings of the API server

  /**
   * The settings of the API server. Throws FAILED_PRECONDITION until `initializeSettings` has set up the server, and
   * CONFIG_INVALID for a broken certificate.
   */
  getSettings(): ServerSettings {
    const data = this.#config('error retrieving argocd-cm');
    const secrets = this.store.secrets.list();
    if (this.#serverSettings?.data !== data || this.#serverSettings.secrets !== secrets) {
      const { settings: value, problems } = this.readSettings();
      const [first] = problems;
      if (first) throw new ArgoError(first.code, problems.map(({ message }) => message).join('\n'));
      this.#serverSettings = { data, secrets, value };
    }
    return this.#serverSettings.value;
  }

  /** The settings as far as they are there, and what is wrong with the rest. For the setup of the server. */
  readSettings(): { settings: ServerSettings; problems: ArgoError[] } {
    const data = this.#config('error retrieving argocd-cm');
    const secret = this.#secret('error retrieving argocd-secret');
    const problems: ArgoError[] = [];
    const signature = secretBytes(secret, 'server.secretkey');
    if (signature === undefined)
      problems.push(new ArgoError('FAILED_PRECONDITION', 'server.secretkey is missing'));

    const ownData = secretData(secret);
    const secrets = new Map(
      this.store.secrets
        .list()
        .filter((object) => labelsOf(object)['app.kubernetes.io/part-of'] === 'argocd')
        .flatMap((object) =>
          [...secretData(object)].map(([key, value]) => [`${nameOf(object)}:${key}`, value]),
        ),
    );
    for (const [key, value] of ownData) secrets.set(key, value);
    let certificate: KeyPair | undefined;
    let isExternal = false;
    try {
      certificate = this.#certificateOf(this.store.secrets.get(TLS_SECRET));
      isExternal = certificate !== undefined;
      certificate ??= this.#certificateOf(secret);
    } catch (error) {
      if (!isArgoError(error)) throw error;
      problems.push(error);
    }
    const settings = new ServerSettings(
      { data, secret: ownData, signature, secrets, certificate, certificateIsExternal: isExternal },
      this.#logger,
    );
    return { settings, problems };
  }

  #certificateOf(secret: KubernetesObject | undefined): KeyPair | undefined {
    if (secret === undefined) return undefined;
    const known = this.#certificates.get(secret);
    if (known) return known.pair;
    const certificate = secretBytes(secret, 'tls.crt');
    const privateKey = secretBytes(secret, 'tls.key');
    if (certificate === undefined || privateKey === undefined) return undefined;
    this.#logger.info(`Loading TLS configuration from secret ${this.store.namespace}/${nameOf(secret)}`);
    const pair = parseKeyPair(certificate.toString('latin1'), privateKey.toString('latin1'));
    this.#certificates.set(secret, { pair });
    return pair;
  }

  #secret(context?: string): KubernetesObject {
    try {
      return this.store.getSecret(SECRET);
    } catch (error) {
      if (context === undefined || !(error instanceof ArgoError)) throw error;
      throw new ArgoError(error.code, `${context}: ${error.message}`, { cause: error });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Accounts

  /** All local accounts by name. Throws CONFIG_INVALID for a broken one. */
  getAccounts(): Map<string, Account> {
    return parseAccounts(this.#config(), secretData(this.#secret()), this.#logger);
  }

  /** One local account. Throws NOT_FOUND. */
  getAccount(name: string): Account {
    const account = this.getAccounts().get(name);
    if (account) return account;
    throw new StatusError('NotFound', `account '${name}' does not exist`);
  }

  /** Creates an account. Throws ALREADY_EXISTS. */
  async addAccount(name: string, account: Account, signal?: AbortSignal): Promise<void> {
    if (this.getAccounts().has(name))
      throw new StatusError('AlreadyExists', `account '${name}' already exists`);
    await this.#saveAccount(name, account, signal);
  }

  /** Changes an account. `change` gets called again when somebody else changed the settings in the meantime. */
  async updateAccount(
    name: string,
    change: (account: Account) => Account | Promise<Account>,
    signal?: AbortSignal,
  ): Promise<void> {
    let isRetry = false;
    await retry(
      async () => {
        if (isRetry) {
          await this.store.refresh('ConfigMap', CONFIG_MAP, signal);
          await this.store.refresh('Secret', SECRET, signal);
        }
        isRetry = true;
        await this.#saveAccount(name, await change(this.getAccount(name)), signal);
      },
      {
        attempts: 4,
        delayMs: 10,
        factor: 5,
        isRetryable: (error) => isArgoError(error, 'CONFLICT'),
        ...(signal && { signal }),
      },
    );
  }

  async #saveAccount(name: string, account: Account, signal: AbortSignal | undefined): Promise<void> {
    const changes = accountChanges(name, account, this.#config(), secretData(this.#secret()));
    // The ConfigMap comes first: an account without a password is better than a password without an account.
    await this.updateConfigMap(CONFIG_MAP, changes.data, signal);
    await this.updateSecret(SECRET, changes.secrets, signal);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Writing

  /** Sets and removes values of a ConfigMap; creates it when it is missing. Throws CONFLICT. */
  async updateConfigMap(
    name: string,
    changes: ReadonlyMap<string, string | undefined>,
    signal?: AbortSignal,
  ): Promise<void> {
    const before = this.store.configMaps.get(name);
    const after = withConfigMapChanges(before ?? newObject('ConfigMap', name), changes);
    if (before === undefined || !isDeepStrictEqual(before['data'] ?? {}, after['data']))
      await this.store.save(after, signal);
  }

  /** Sets and removes values of a secret; creates it when it is missing. Throws CONFLICT. */
  async updateSecret(name: string, changes: SecretChanges, signal?: AbortSignal): Promise<void> {
    const before = this.store.secrets.get(name);
    const after = withSecretData(before ?? newObject('Secret', name), changes);
    if (before === undefined || !isDeepStrictEqual(before['data'] ?? {}, after['data']))
      await this.store.save(after, signal);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Following changes

  /**
   * Calls the listener with the new settings after every change of a ConfigMap or secret that is part of Argo CD.
   * Broken settings are logged and not passed on. Returns how to stop that.
   */
  subscribe(listener: (settings: ServerSettings) => void): () => void {
    const notify = ({ before, after }: ObjectChange): void => {
      if (after === undefined || labelsOf(after)['app.kubernetes.io/part-of'] !== 'argocd') return;
      if (before === undefined && Date.parse(after.metadata?.creationTimestamp ?? '') <= this.#startedAt)
        return;
      if (before && before.metadata?.resourceVersion === after.metadata?.resourceVersion) return;
      let settings: ServerSettings;
      try {
        settings = this.getSettings();
      } catch (error) {
        this.#logger.warn(`Unable to parse updated settings: ${errorMessage(error)}`);
        return;
      }
      listener(settings);
    };
    return allOf(this.store.configMaps.onChange(notify), this.store.secrets.onChange(notify));
  }

  /** Calls the listener after every change of `argocd-cm`, a repository or a cluster. Returns how to stop that. */
  onRepoOrClusterChanged(listener: () => void): () => void {
    const when =
      (isRelevant: (object: KubernetesObject) => boolean) =>
      ({ before, after }: ObjectChange): void => {
        const object = after ?? before;
        if (object && isRelevant(object)) listener();
      };
    return allOf(
      this.store.configMaps.onChange(when(isMainConfigMap)),
      this.store.secrets.onChange(when((object) => labelsOf(object)[SECRET_TYPE_LABEL] === 'repository')),
      this.store.clusterSecrets.onChange(when(() => true)),
    );
  }
}

const allOf =
  (...stops: (() => void)[]): (() => void) =>
  () => {
    for (const stop of stops) stop();
  };

/** Puts `context` before the message of an error in the settings. */
function decode<T>(context: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `${context}${errorMessage(error)}`, { cause: error });
  }
}
