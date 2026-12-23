/** The settings of the API server: what it shows, and how users log in. */
import { createHash, X509Certificate } from 'node:crypto';
import { posix } from 'node:path';
import { keyFromPassphrase } from '../auth/crypto.ts';
import { parseDuration } from '../duration.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { formatUrl } from '../gotemplate/url.ts';
import { getArray, isObject, type JsonObject, sortedKeys } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { anything, decodeYaml, decodeYamlPartially, list, mapOf, parseInteger, text } from './go-decode.ts';
import type { KeyPair } from './key-pair.ts';
import type { Data } from './objects.ts';
import {
  graphApiEndpointOf,
  type OidcConfig,
  parseOidcConfig,
  validateOidcConfigWithSecrets,
} from './oidc-config.ts';
import { replaceSecretReference } from './secret-references.ts';
import { parseSimpleDuration } from './time.ts';
import { parseSettingUrl, validateExternalUrl } from './urls.ts';

/** Client ids of Argo CD's server and its CLI at the bundled Dex. */
export const DEX_CLIENT_ID = 'argo-cd';
/** See {@link DEX_CLIENT_ID}. */
export const DEX_CLI_CLIENT_ID = 'argo-cd-cli';

const DEX_API = '/api/dex';
const DEX_CALLBACK = '/api/dex/callback';
const CALLBACK = '/auth/callback';
const DAY = 86_400_000;
const DEFAULT_PASSWORD_PATTERN = '^.{8,32}$';
const DEFAULT_SHELLS = ['bash', 'sh', 'powershell', 'cmd'];
const DOWNLOADS = [
  'darwin-amd64',
  'darwin-arm64',
  'windows-amd64',
  'linux-amd64',
  'linux-arm64',
  'linux-ppc64le',
  'linux-s390x',
];

/** Secrets that webhook senders prove they know. Empty when not set. */
export interface WebhookSecrets {
  readonly github: string;
  readonly dockerHub: string;
  readonly gitlab: string;
  readonly bitbucketUuid: string;
  readonly bitbucketServer: string;
  readonly gogs: string;
  readonly harbor: string;
  readonly azureDevOpsUsername: string;
  readonly azureDevOpsPassword: string;
}

/** How to check the certificate of an identity provider. */
export interface ProviderTls {
  /** Trusted certificates as PEM instead of those of the system. */
  readonly ca?: string;
  readonly rejectUnauthorized: boolean;
}

/** Where the settings of the server come from. */
export interface ServerSettingsInput {
  /** `argocd-cm` */
  readonly data: Data;
  /** `argocd-secret` */
  readonly secret: Data;
  /** `server.secretkey` of `argocd-secret`: the key that signs session tokens. */
  readonly signature: Buffer | undefined;
  /** All secrets that settings may refer to: `key` for those of `argocd-secret`, `name:key` for others. */
  readonly secrets: Data;
  readonly certificate: KeyPair | undefined;
  /** True when the certificate is in the secret `argocd-server-tls`, which Argo CD never changes. */
  readonly certificateIsExternal: boolean;
}

/** Where to download the CLI, by operating system and architecture, from `help.download.<name>`. */
export const parseDownloads = (data: Data): Map<string, string> =>
  new Map(
    DOWNLOADS.flatMap((name) => {
      const url = data.get(`help.download.${name}`);
      return url === undefined ? [] : [[name, url] as const];
    }),
  );

/** The regular expression that new passwords must match. */
export const passwordPatternOf = (data: Data): string =>
  data.get('passwordPattern') || DEFAULT_PASSWORD_PATTERN;

/** The settings at one point in time. What is wrong in `argocd-cm` is logged and otherwise treated as missing. */
export class ServerSettings {
  readonly url: string;
  readonly additionalUrls: readonly string[];
  readonly statusBadgeEnabled: boolean;
  readonly statusBadgeRootUrl: string;
  readonly dexConfig: string;
  /** The connector that users are sent to without asking; empty when they can choose. */
  readonly dexAuthConnectorId: string;
  readonly oidcConfigRaw: string;
  readonly oidcConfig: OidcConfig | undefined;
  readonly certificate: KeyPair | undefined;
  readonly certificateIsExternal: boolean;
  readonly anonymousUserEnabled: boolean;
  readonly userSessionDurationMs: number;
  readonly kustomizeBuildOptions: string;
  readonly uiCssUrl: string;
  readonly uiBannerContent: string;
  readonly uiBannerUrl: string;
  readonly uiBannerPermanent: boolean;
  readonly uiBannerPosition: string;
  readonly uiLoginButtonText: string;
  readonly resourceViewEnabled: boolean;
  readonly passwordPattern: string;
  readonly binaryUrls: ReadonlyMap<string, string>;
  readonly maxPodLogsToRender: number;
  readonly execEnabled: boolean;
  readonly execShells: readonly string[];
  readonly trackingMethod: string;
  readonly oidcTlsInsecureSkipVerify: boolean;
  /** `extension.config` under the key `''` and `extension.config.<name>` under the name. */
  readonly extensionConfig: ReadonlyMap<string, string>;
  readonly impersonationEnabled: boolean;
  readonly requireOverridePrivilegeForRevisionSync: boolean;
  /** Values that `$name` in settings refers to. */
  readonly secrets: Data;
  readonly #signature: Buffer | undefined;
  readonly #secret: Data;
  readonly #logger: Logger;
  readonly #hasDex: boolean;
  #encryptionKey: Buffer | undefined;

  constructor(input: ServerSettingsInput, logger: Logger) {
    const { data, secrets } = input;
    const get = (key: string): string => data.get(key) ?? '';
    const isOn = (key: string): boolean => data.get(key) === 'true';
    this.#logger = logger;
    this.#signature = input.signature;
    this.#secret = input.secret;
    this.secrets = secrets;
    this.certificate = input.certificate;
    this.certificateIsExternal = input.certificateIsExternal;

    this.url = get('url');
    this.additionalUrls = this.#additionalUrls(get('additionalUrls'));
    this.dexConfig = get('dex.config');
    const dex = this.#parseDexConfig();
    this.#hasDex = this.url !== '' && dex !== undefined && Object.keys(dex).length > 0;
    this.oidcConfigRaw = get('oidc.config');
    this.dexAuthConnectorId =
      this.oidcConfigRaw === '' ? this.#connectorId(get('dex.auth.connectorId'), dex) : '';
    this.#check('OIDC config', () => validateOidcConfigWithSecrets(this.oidcConfigRaw, secrets, logger));
    this.oidcConfig = parseOidcConfig(this.oidcConfigRaw, secrets, logger);
    this.oidcTlsInsecureSkipVerify = isOn('oidc.tls.insecure.skip.verify');
    this.anonymousUserEnabled = isOn('users.anonymous.enabled');
    this.userSessionDurationMs = this.#parsed(data, 'users.session.duration', DAY, parseSimpleDuration);
    this.passwordPattern = passwordPatternOf(data);

    this.statusBadgeEnabled = isOn('statusbadge.enabled');
    this.statusBadgeRootUrl = get('statusbadge.url');
    this.uiCssUrl = get('ui.cssurl');
    this.uiBannerContent = get('ui.bannercontent');
    this.uiBannerUrl = get('ui.bannerurl');
    this.uiBannerPermanent = isOn('ui.bannerpermanent');
    this.uiBannerPosition = get('ui.bannerposition');
    this.uiLoginButtonText = get('ui.loginButtonText');
    this.resourceViewEnabled = !isOn('ui.view.resources.disabled');
    this.binaryUrls = parseDownloads(data);
    this.#check('URL in configmap', () => validateExternalUrl(this.url));
    this.#check('UI banner URL in configmap', () => validateExternalUrl(this.uiBannerUrl));

    this.kustomizeBuildOptions = get('kustomize.buildOptions');
    this.maxPodLogsToRender = this.#parsed(data, 'server.maxPodLogsToRender', 0, parseInteger);
    this.execEnabled = isOn('exec.enabled');
    this.execShells = get('exec.shells') === '' ? DEFAULT_SHELLS : get('exec.shells').split(',');
    this.trackingMethod = get('application.resourceTrackingMethod');
    this.extensionConfig = extensionsOf(data);
    this.impersonationEnabled = isOn('application.sync.impersonation.enabled');
    this.requireOverridePrivilegeForRevisionSync = isOn(
      'application.sync.requireOverridePrivilegeForRevisionSync',
    );
  }

  #check(what: string, check: () => void): void {
    try {
      check();
    } catch (error) {
      this.#logger.warn(`Failed to validate ${what}: ${errorMessage(error)}`);
    }
  }

  #parsed(data: Data, key: string, fallback: number, parse: (value: string) => number): number {
    const value = data.get(key);
    if (value === undefined) return fallback;
    try {
      return parse(value);
    } catch (error) {
      this.#logger.warn(`Failed to parse '${key}' key: ${errorMessage(error)}`);
      return fallback;
    }
  }

  #additionalUrls(yaml: string): string[] {
    const { value: urls = [], error } = decodeYamlPartially(yaml, list(text));
    if (error) this.#logger.warn(`Failed to decode all additional URLs in configmap: ${error.message}`);
    for (const url of urls) this.#check('external URL in configmap', () => validateExternalUrl(url));
    return urls;
  }

  #parseDexConfig(): JsonObject | undefined {
    try {
      return parseDexConfig(this.dexConfig);
    } catch (error) {
      this.#logger.warn(`invalid dex yaml config: ${errorMessage(error)}`);
      return undefined;
    }
  }

  #connectorId(id: string, dex: JsonObject | undefined): string {
    if (id === '' || dex === undefined || !Array.isArray(dex['connectors'])) return '';
    if (getArray(dex, 'connectors')?.some((connector) => isObject(connector) && connector['id'] === id))
      return id;
    this.#logger.warn(`dex.auth.connectorId is not found in dex connectors: ${id}`);
    return '';
  }

  /** The key that signs session tokens. Throws FAILED_PRECONDITION when the server was never set up. */
  get serverSignature(): Buffer {
    if (this.#signature === undefined)
      throw new ArgoError('FAILED_PRECONDITION', 'server.secretkey is missing');
    return this.#signature;
  }

  /** True when `argocd-secret` has a key for session tokens. */
  get hasServerSignature(): boolean {
    return this.#signature !== undefined;
  }

  /** The key that encrypts login states and cached tokens. */
  get serverEncryptionKey(): Buffer {
    this.#encryptionKey ??= keyFromPassphrase(this.#signature ?? '');
    return this.#encryptionKey;
  }

  /** The secrets of webhooks. */
  get webhookSecrets(): WebhookSecrets {
    const get = (name: string): string =>
      replaceSecretReference(this.#secret.get(`webhook.${name}`) ?? '', this.secrets, this.#logger);
    return {
      github: get('github.secret'),
      dockerHub: get('dockerhub.secret'),
      gitlab: get('gitlab.secret'),
      bitbucketUuid: get('bitbucket.uuid'),
      bitbucketServer: get('bitbucketserver.secret'),
      gogs: get('gogs.secret'),
      harbor: get('harbor.secret'),
      azureDevOpsUsername: get('azuredevops.username'),
      azureDevOpsPassword: get('azuredevops.password'),
    };
  }

  /** True when users can log in through the bundled Dex or another provider. */
  get isSsoConfigured(): boolean {
    return this.isDexConfigured || this.oidcConfig !== undefined;
  }

  /** True when the bundled Dex has a configuration. It also needs the URL of the server. */
  get isDexConfigured(): boolean {
    return this.#hasDex;
  }

  /** The provider that issues the tokens; empty without one. */
  get issuerUrl(): string {
    return this.oidcConfig ? (this.oidcConfig.issuer ?? '') : this.#dexUrl;
  }

  get #dexUrl(): string {
    return this.dexConfig === '' ? '' : `${this.url}${DEX_API}`;
  }

  /** The base URL of the user info endpoint. */
  get userInfoBaseUrl(): string {
    const url = this.oidcConfig?.userInfoBaseURL ?? '';
    try {
      validateExternalUrl(url);
      if (this.oidcConfig) return url;
    } catch {
      // Falls back to Dex like the original.
    }
    return this.#dexUrl;
  }

  /** How long answers of the user info endpoint are kept; 0 when the setting is missing. */
  get userInfoCacheExpirationMs(): number {
    return this.#duration('oidc.config.userInfoCacheExpiration', this.oidcConfig?.userInfoCacheExpiration);
  }

  /** How long before their end tokens are refreshed. */
  get refreshTokenThresholdMs(): number {
    return this.#duration('oidc.config.refreshTokenThreshold', this.oidcConfig?.refreshTokenThreshold);
  }

  /** How long groups that came from Microsoft Graph are kept; 0 when the setting is missing. */
  get azureGroupsCacheExpirationMs(): number {
    return this.#duration(
      'oidc.config.azure.userGroupOverageClaimCacheExpiration',
      this.oidcConfig?.azure?.userGroupOverageClaimCacheExpiration,
    );
  }

  #duration(key: string, value = ''): number {
    if (value === '') return 0;
    try {
      return parseDuration(value);
    } catch (error) {
      this.#logger.warn(`Failed to parse '${key}' key: ${errorMessage(error)}`);
      return 0;
    }
  }

  /** The id of the server at the provider. */
  get oauth2ClientId(): string {
    if (this.oidcConfig) return this.oidcConfig.clientID ?? '';
    return this.dexConfig === '' ? '' : DEX_CLIENT_ID;
  }

  /** The secret of the server at the provider. */
  get oauth2ClientSecret(): string {
    if (this.oidcConfig) return this.oidcConfig.clientSecret ?? '';
    return this.dexConfig === '' ? '' : this.dexOAuth2ClientSecret;
  }

  /** The secret of the server at the bundled Dex, which follows from the key of the server. */
  get dexOAuth2ClientSecret(): string {
    const digest = createHash('sha256')
      .update(this.#signature ?? '')
      .digest('base64');
    return digest.replaceAll('+', '-').replaceAll('/', '_').slice(0, 40);
  }

  /** Whom tokens may be meant for. */
  get oauth2AllowedAudiences(): string[] {
    const config = this.oidcConfig;
    if (config) {
      if (config.allowedAudiences?.length) return config.allowedAudiences;
      return [config.clientID ?? '', ...(config.cliClientID ? [config.cliClientID] : [])];
    }
    return this.dexConfig === '' ? [] : [DEX_CLIENT_ID, DEX_CLI_CLIENT_ID];
  }

  /** Where Microsoft Graph lists the groups of a user; empty when that is not wanted. */
  get azureGraphApiEndpoint(): string {
    return graphApiEndpointOf(this.oidcConfig, this.#logger);
  }

  /** How to connect to the provider; `undefined` for the defaults of the system. */
  get oidcTls(): ProviderTls | undefined {
    const rejectUnauthorized = !this.oidcTlsInsecureSkipVerify;
    if (!this.oidcConfig) return this.certificate && { ca: this.certificate.certificate, rejectUnauthorized };
    const rootCa = this.oidcConfig.rootCA ?? '';
    const ca = rootCa === '' ? '' : validCertificates(rootCa);
    if (rootCa !== '' && ca === '')
      this.#logger.warn('failed to append certificates from PEM: proceeding without custom rootCA');
    return { ...(ca !== '' && { ca }), rejectUnauthorized };
  }

  /** Where the provider sends users after the login. Throws INVALID_ARGUMENT for a broken URL. */
  get redirectUrl(): string {
    return withPath(this.url, CALLBACK);
  }

  /** The same for the additional URLs. */
  get additionalRedirectUrls(): string[] {
    return this.additionalUrls.map((url) => withPath(url, CALLBACK));
  }

  /** Where other providers send users after a login with Dex. */
  get dexRedirectUrl(): string {
    return withPath(this.url, DEX_CALLBACK);
  }

  /** The one of the configured URLs that a request was sent to, by `Host` header and request target. */
  urlForRequest(host: string, requestTarget: string): string {
    const matching = [this.url, ...this.additionalUrls].find((candidate) => {
      const url = parseSettingUrl(candidate);
      const isRoot = url.path === '' && url.opaque === '';
      const target = formatUrl({ ...url, scheme: '', userinfo: undefined, host: '', fragment: '' });
      return url.host === host && requestTarget.startsWith(isRoot ? `/${target}` : target);
    });
    return matching ?? this.url;
  }

  /** Where the provider sends the user that made this request. */
  redirectUrlForRequest(host: string, requestTarget: string): string {
    return withPath(this.urlForRequest(host, requestTarget), CALLBACK);
  }
}

/** Reads `dex.config`. Throws CONFIG_INVALID. */
export const parseDexConfig = (yaml: string): JsonObject =>
  Object.fromEntries(decodeYaml(yaml, mapOf(anything)) ?? []);

function extensionsOf(data: Data): Map<string, string> {
  const prefix = 'extension.config';
  const keys = sortedKeys(Object.fromEntries(data)).filter((key) => key.startsWith(prefix));
  return new Map(keys.map((key) => [key.slice(prefix.length).replace(/^\./, ''), data.get(key) ?? '']));
}

function withPath(base: string, path: string): string {
  const url = parseSettingUrl(base);
  return formatUrl({ ...url, path: posix.join(url.path, path) });
}

/** Those certificates in a PEM text that can be read. */
function validCertificates(pem: string): string {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];
  const isValid = (block: string): boolean => {
    try {
      return new X509Certificate(block).raw.length > 0;
    } catch {
      return false;
    }
  };
  return blocks.filter(isValid).join('\n');
}
