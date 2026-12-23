/** Access tokens for repositories from GitHub Apps, Google Cloud and Azure, kept until shortly before they expire. */
import { createHash, createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ArgoError, errorMessage } from '../errors.ts';
import { getNumber, getString, type JsonObject, parseJsonObject, stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { durationFromEnv, type Environment, numberFromEnv } from './env.ts';
import {
  type HttpRequest,
  type HttpResponse,
  readErrorText,
  readJsonObject,
  sendRequest,
  type TlsSettings,
} from './http.ts';
import type { ProxySettings } from './proxy.ts';
import { domainFromBaseUrl, extractOrgFromRepoUrl, sanitizeRepoUrl } from './url.ts';

/** The application id of Azure DevOps, for which tokens are requested. */
const AZURE_DEVOPS_SCOPE = '499b84ac-1321-427f-aa17-267ca6975798/.default';
const AZURE_PUBLIC_CLOUD = 'https://login.microsoftonline.com';
const MINUTE = 60_000;

/** A token with the time at which it expires, in milliseconds since 1970. */
export interface AccessToken {
  token: string;
  expiresAt: number;
}

/** How the requests of a token source are sent. */
export interface TokenTransport {
  tls?: TlsSettings;
  proxy?: ProxySettings;
}

/** A GitHub App and the repository it is used for. */
export interface GitHubApp extends TokenTransport {
  appId: number;
  /** Found through the API when it is 0. */
  installationId: number;
  /** PEM key of the app. */
  privateKey: string;
  /** API URL of a GitHub Enterprise server; `https://api.github.com` when empty. */
  baseUrl: string;
  repoUrl: string;
}

/** An Azure service principal with its secret. */
export interface AzureServicePrincipal extends TokenTransport {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Login URL of a sovereign cloud; the public one when empty. */
  endpoint: string;
}

/** Fetches a token for a scope; replaces the workload identity of the environment. */
export type AzureTokenProvider = (scope: string, signal?: AbortSignal) => Promise<AccessToken>;

/** Options of {@link TokenSource}. */
export interface TokenSourceOptions {
  env?: Environment;
  logger?: Logger;
  /** Used for repositories with Azure workload identity; by default the environment of the pod decides. */
  azureTokenProvider?: AzureTokenProvider;
}

interface CacheEntry {
  value: Promise<AccessToken>;
  /** Set once the value has arrived. */
  expiresAt: number;
}

/** Fetches and caches tokens. Requests for the same token share one call. */
export class TokenSource {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #env: Environment;
  readonly #logger: Logger;
  readonly #azureTokenProvider: AzureTokenProvider;
  readonly #timeoutMs: number;

  constructor(options: TokenSourceOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#logger = options.logger ?? silentLogger;
    this.#timeoutMs = durationFromEnv(this.#env, 'ARGOCD_GIT_REQUEST_TIMEOUT', 15_000);
    this.#azureTokenProvider =
      options.azureTokenProvider ?? ((scope, signal) => this.#azureWorkloadIdentity(scope, signal));
  }

  /** A token of the app's installation for the owner of the repository. */
  async gitHubApp(app: GitHubApp, signal?: AbortSignal): Promise<string> {
    return wrapped('failed to create GitHub app installation transport', async () => {
      const key = readGitHubKey(app.privateKey);
      const installationId = app.installationId || (await this.#installationId(app, key, signal));
      const { privateKey, appId, baseUrl } = app;
      const cacheKey = `github|${sha256(`${privateKey} ${appId} ${installationId} ${baseUrl}`)}`;
      const fetchToken = (): Promise<AccessToken> => this.#gitHubToken(app, key, installationId, signal);
      return (await this.#cached(cacheKey, MINUTE, signal, fetchToken)).token;
    });
  }

  /** The name and email address under which the app makes commits. */
  async gitHubAppUser(app: GitHubApp, signal?: AbortSignal): Promise<{ name: string; email: string }> {
    const base = gitHubBaseUrl(app);
    const get = async (path: string, authorization: string): Promise<JsonObject> => {
      const response = await this.#send(app, { url: `${base}${path}`, headers: { authorization }, signal });
      if (response.status !== 200) throw await gitHubError(response);
      return readJsonObject(response);
    };
    const details = await wrapped('failed to get app info', () =>
      get('/app', `Bearer ${gitHubJwt(app.appId, readGitHubKey(app.privateKey))}`),
    );
    const token = await this.gitHubApp(app, signal);
    const login = `${getString(details, 'slug') ?? ''}[bot]`;
    const user = await wrapped('failed to get app user info', () =>
      get(`/users/${encodeURIComponent(login)}`, `token ${token}`),
    );
    const name = getString(user, 'login') ?? '';
    return { name, email: `${getNumber(user, 'id') ?? 0}+${name}@users.noreply.github.com` };
  }

  async #gitHubToken(
    app: GitHubApp,
    key: KeyObject,
    installationId: number,
    signal: AbortSignal | undefined,
  ): Promise<AccessToken> {
    const url = `${gitHubBaseUrl(app)}/app/installations/${installationId}/access_tokens`;
    const prefix = `could not refresh installation id ${installationId}'s token`;
    const response = await wrapped(
      `${prefix}: could not get access_tokens from GitHub API for installation ID ${installationId}`,
      () =>
        this.#send(app, {
          url,
          method: 'POST',
          headers: { authorization: `Bearer ${gitHubJwt(app.appId, key)}`, accept: GITHUB_MEDIA_TYPE },
          signal,
        }),
    );
    if (response.status < 200 || response.status > 299) {
      response.body.destroy();
      const text = `${prefix}: received non 2xx response status "${response.statusText}" when fetching ${url}`;
      throw new ArgoError(response.status < 500 ? 'UNAUTHENTICATED' : 'UNAVAILABLE', text);
    }
    const body = await readJsonObject(response);
    return {
      token: getString(body, 'token') ?? '',
      expiresAt: Date.parse(getString(body, 'expires_at') ?? '') || Date.now(),
    };
  }

  async #installationId(app: GitHubApp, key: KeyObject, signal: AbortSignal | undefined): Promise<number> {
    const repo = sanitizeRepoUrl(app.repoUrl);
    const org = await wrapped(
      `failed to extract organization from repository URL ${repo} for GitHub App installation discovery`,
      async () => extractOrgFromRepoUrl(app.repoUrl),
    );
    const hint = `ensure the GitHub App (ID: ${app.appId}) is installed for this organization`;
    return wrapped(
      `failed to discover GitHub App installation ID for organization ${org}: ${hint}`,
      async () => {
        const cacheKey = `github-installation|${org}:${domainFromBaseUrl(app.baseUrl)}:${app.appId}`;
        // The installation does not depend on the key, but an error may: keep them apart.
        const { token } = await this.#cached(
          `${cacheKey}|${sha256(app.privateKey)}`,
          0,
          signal,
          async () => ({
            token: String(await this.#findInstallation(app, key, org, signal)),
            expiresAt: Date.now() + 60 * MINUTE,
          }),
        );
        return Number(token);
      },
    );
  }

  async #findInstallation(
    app: GitHubApp,
    key: KeyObject,
    org: string,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const base = enterpriseApiUrl(gitHubBaseUrl(app));
    // The owner of a repository is an organization or a user.
    for (const kind of ['orgs', 'users']) {
      const response = await this.#send(app, {
        url: `${base}/${kind}/${encodeURIComponent(org)}/installation`,
        headers: { authorization: `Bearer ${gitHubJwt(app.appId, key)}`, accept: GITHUB_MEDIA_TYPE },
        signal,
      });
      if (response.status === 404) {
        response.body.destroy();
        continue;
      }
      if (response.status !== 200) {
        const error = await gitHubError(response);
        throw new ArgoError(error.code, `failed to find installation: ${error.message}`);
      }
      const id = getNumber(await readJsonObject(response), 'id') ?? 0;
      this.#logger.info(`Discovered GitHub App installation ID ${id} for org ${org} (app ${app.appId})`);
      return id;
    }
    throw new ArgoError('NOT_FOUND', `installation not found for org: ${org}`);
  }

  /** A token for the service account (or user) of a Google credentials file. */
  async googleCloud(credentials: string, signal?: AbortSignal): Promise<string> {
    const file = readGoogleCredentials(credentials);
    const fetchToken = (): Promise<AccessToken> => this.#googleToken(file, signal);
    return (await this.#cached(`google|${sha256(credentials)}`, 10_000, signal, fetchToken)).token;
  }

  async #googleToken(file: JsonObject, signal: AbortSignal | undefined): Promise<AccessToken> {
    const type = getString(file, 'type') ?? 'service_account';
    const url = getString(file, 'token_uri') || 'https://oauth2.googleapis.com/token';
    const field = (name: string): string => getString(file, name) ?? '';
    if (type === 'authorized_user') {
      return this.#oauthToken(url, {}, signal, {
        grant_type: 'refresh_token',
        client_id: field('client_id'),
        client_secret: field('client_secret'),
        refresh_token: field('refresh_token'),
      });
    }
    if (type !== 'service_account') {
      throw new ArgoError('UNIMPLEMENTED', `Google credentials of type "${type}" are not supported`);
    }
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: field('client_email'),
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: url,
      iat: now,
      exp: now + 3600,
    };
    const key = readPrivateKey(field('private_key'), 'private key should be a PEM or plain PKCS1 or PKCS8');
    return this.#oauthToken(url, {}, signal, {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signJwt({ alg: 'RS256', typ: 'JWT', kid: field('private_key_id') }, claims, key),
    });
  }

  /** A token for Azure DevOps from the workload identity of the pod. */
  async azureWorkloadIdentity(signal?: AbortSignal): Promise<string> {
    return wrapped('failed to get Azure access token', async () => {
      const fetchToken = (): Promise<AccessToken> => this.#azureTokenProvider(AZURE_DEVOPS_SCOPE, signal);
      return (await this.#cached('azure-workload-identity', 5 * MINUTE, signal, fetchToken)).token;
    });
  }

  async #azureWorkloadIdentity(scope: string, signal: AbortSignal | undefined): Promise<AccessToken> {
    return azureWorkloadIdentityToken(this.#env, scope, signal);
  }

  /** A token for Azure DevOps for a service principal. */
  async azureServicePrincipal(principal: AzureServicePrincipal, signal?: AbortSignal): Promise<string> {
    const { tenantId, clientId, clientSecret } = principal;
    const endpoint = principal.endpoint || AZURE_PUBLIC_CLOUD;
    const minutes = numberFromEnv(this.#env, 'ARGOCD_AZURE_SERVICE_PRINCIPAL_CREDS_EXPIRATION_DURATION', 59);
    return wrapped('failed to get Azure access token', async () => {
      const cacheKey = `azure|${sha256(`${tenantId} ${clientId} ${clientSecret} ${endpoint}`)}`;
      const fetched = await this.#cached(cacheKey, 0, signal, async () => {
        const token = await this.#oauthToken(azureTokenUrl(endpoint, tenantId), principal, signal, {
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
          scope: AZURE_DEVOPS_SCOPE,
        });
        return {
          token: token.token,
          expiresAt: Math.min(token.expiresAt, Date.now() + Math.min(minutes, 59) * MINUTE),
        };
      });
      return fetched.token;
    });
  }

  /** The password for an Azure container registry from the workload identity of the pod. */
  async azureContainerRegistry(host: string, tls: TlsSettings, signal?: AbortSignal): Promise<string> {
    const fetchToken = async (): Promise<AccessToken> => {
      const { realm, service } = await wrapped('failed to challenge Azure Container Registry', () =>
        challengeRegistry(host, tls, signal),
      );
      return wrapped('failed to get Azure access token after challenge', async () => {
        const resource = this.#env['AZURE_ARM_TOKEN_RESOURCE'] || 'https://management.core.windows.net';
        const { token } = await wrapped('failed to get Azure access token', () =>
          this.#azureTokenProvider(`${resource}/.default`, signal),
        );
        return exchangeRegistryToken(realm, service, token, tls, signal);
      });
    };
    return (await this.#cached(`azure-registry|${host}`, 5 * MINUTE, signal, fetchToken)).token;
  }

  #send(transport: TokenTransport, request: HttpRequest): Promise<HttpResponse> {
    const { tls, proxy } = transport;
    return sendRequest({
      ...request,
      timeoutMs: this.#timeoutMs,
      maxRedirects: 0,
      ...(tls ? { tls } : {}),
      ...(proxy ? { proxy } : {}),
    });
  }

  #oauthToken(
    url: string,
    transport: TokenTransport,
    signal: AbortSignal | undefined,
    form: Record<string, string>,
  ): Promise<AccessToken> {
    return requestOAuthToken(url, form, { ...transport, timeoutMs: this.#timeoutMs, signal });
  }

  /** Returns the cached token, or fetches it when it is missing or about to expire. */
  async #cached(
    key: string,
    marginMs: number,
    signal: AbortSignal | undefined,
    fetchToken: () => Promise<AccessToken>,
  ): Promise<AccessToken> {
    for (;;) {
      const existing = this.#cache.get(key);
      const isOwn = !existing || existing.expiresAt - marginMs <= Date.now();
      const entry = isOwn ? { value: fetchToken(), expiresAt: Number.POSITIVE_INFINITY } : existing;
      if (isOwn) this.#cache.set(key, entry);
      try {
        const token = await untilAborted(entry.value, signal);
        entry.expiresAt = token.expiresAt;
        this.#evict();
        return token;
      } catch (error) {
        if (this.#cache.get(key) === entry) this.#cache.delete(key);
        // The shared call was aborted by the caller that started it, not by this one.
        if (isOwn || signal?.aborted || !(error instanceof ArgoError) || error.code !== 'ABORTED')
          throw error;
      }
    }
  }

  #evict(): void {
    const now = Date.now();
    for (const [key, entry] of this.#cache) if (entry.expiresAt <= now) this.#cache.delete(key);
  }
}

/** Stops waiting for shared work when the own caller gives up; the work itself goes on for the others. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void =>
      reject(new ArgoError('ABORTED', 'context canceled', { cause: signal.reason }));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const GITHUB_MEDIA_TYPE = 'application/vnd.github.v3+json';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Puts the step that failed in front of an error, and keeps its code. */
async function wrapped<T>(context: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const code = error instanceof ArgoError ? error.code : 'INTERNAL';
    throw new ArgoError(code, `${context}: ${errorMessage(error)}`, { cause: error });
  }
}

const gitHubBaseUrl = (app: GitHubApp): string =>
  app.baseUrl === '' ? 'https://api.github.com' : app.baseUrl.replace(/\/+$/, '');

/** The API of an enterprise server is below `/api/v3`, unless the host name says that it is the API. */
function enterpriseApiUrl(baseUrl: string): string {
  const { host, pathname } = new URL(baseUrl);
  const isApi = /\/api\/v3\/?$/.test(pathname) || host.startsWith('api.') || host.includes('.api.');
  return isApi ? baseUrl : `${baseUrl}/api/v3`;
}

async function gitHubError(response: HttpResponse): Promise<ArgoError> {
  let message = await readErrorText(response);
  try {
    message = getString(parseJsonObject(message), 'message') ?? '';
  } catch {
    // Not every proxy answers with JSON; the text is all there is then.
  }
  const code = response.status < 500 ? 'UNAUTHENTICATED' : 'UNAVAILABLE';
  return new ArgoError(
    code,
    `failed to find installation: GET ${response.url}: ${response.status} ${message} []`,
  );
}

const readGitHubKey = (pem: string): KeyObject =>
  readPrivateKey(
    pem,
    'could not parse private key: invalid key: Key must be a PEM encoded PKCS1 or PKCS8 key',
  );

function readPrivateKey(pem: string, message: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    // The error of the crypto library may quote the input.
    throw new ArgoError('INVALID_ARGUMENT', message);
  }
}

function gitHubJwt(appId: number, key: KeyObject): string {
  // The clock of GitHub may be a little behind.
  const issued = Math.floor(Date.now() / 1000) - 30;
  return signJwt({ alg: 'RS256', typ: 'JWT' }, { iss: String(appId), exp: issued + 120, iat: issued }, key);
}

function signJwt(header: object, claims: object, key: KeyObject): string {
  const encode = (value: object): string => Buffer.from(stringifyJson(value)).toString('base64url');
  const content = `${encode(header)}.${encode(claims)}`;
  return `${content}.${createSign('RSA-SHA256').update(content).sign(key, 'base64url')}`;
}

/** Reads a Google credentials file; its content never becomes part of an error. */
export function readGoogleCredentials(text: string): JsonObject {
  try {
    const file = parseJsonObject(text);
    if (getString(file, 'type')) return file;
  } catch {
    // Reported below.
  }
  throw new ArgoError('INVALID_ARGUMENT', 'credentials for Google Cloud Source repositories are invalid');
}

/** Asks an Azure container registry where to get tokens. */
async function challengeRegistry(
  host: string,
  tls: TlsSettings,
  signal: AbortSignal | undefined,
): Promise<{ realm: string; service: string }> {
  const response = await sendRequest({ url: `https://${host}/v2/`, tls, timeoutMs: 10_000, signal });
  response.body.destroy();
  const fail = (problem: string): ArgoError => new ArgoError('UNAUTHENTICATED', problem);
  const challenge = response.headers['www-authenticate'];
  if (response.status !== 401 || !challenge) throw fail(`registry '${host}' did not issue a challenge`);
  const [scheme = '', parameters = ''] = challenge.split(' ', 2);
  if (scheme.toLowerCase() !== 'bearer') {
    throw fail(`registry does not allow 'Bearer' authentication, got '${scheme}'`);
  }
  const values = new Map(
    parameters.split(',').map((parameter): [string, string] => {
      const [name = '', value = ''] = parameter.split('=', 2);
      return [name, value.replace(/^"+|"+$/g, '')];
    }),
  );
  const [realm, service] = [values.get('realm'), values.get('service')];
  if (realm === undefined) throw fail('realm parameter not found in challenge');
  if (service === undefined) throw fail('service parameter not found in challenge');
  return { realm, service };
}

/** Exchanges an Azure token for a refresh token of the registry, which is used like a password. */
async function exchangeRegistryToken(
  realm: string,
  service: string,
  accessToken: string,
  tls: TlsSettings,
  signal: AbortSignal | undefined,
): Promise<AccessToken> {
  const url = new URL(realm);
  // The token must not be sent in the clear, whatever the registry says.
  if (url.protocol !== 'https:')
    throw new ArgoError('UNAUTHENTICATED', 'the realm of the registry is not secure');
  url.pathname = '/oauth2/exchange';
  const response = await sendRequest({
    url: url.toString(),
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'access_token', service, access_token: accessToken }).toString(),
    maxRedirects: 0,
    tls,
    timeoutMs: 10_000,
    signal,
  });
  if (response.status !== 200) {
    response.body.destroy();
    throw new ArgoError('UNAUTHENTICATED', `failed to get refresh token: ${response.statusText}`);
  }
  const token = getString(await readJsonObject(response), 'refresh_token') ?? '';
  return { token, expiresAt: jwtExpiry(token) };
}

/** When a token expires; now when it does not say so. */
function jwtExpiry(token: string): number {
  try {
    const claims = parseJsonObject(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return (getNumber(claims, 'exp') ?? 0) * 1000 || Date.now();
  } catch {
    return Date.now();
  }
}

const azureTokenUrl = (endpoint: string, tenantId: string): string =>
  `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

/** Exchanges the service account token of the pod for an Azure token, as set up by the Azure workload identity webhook. */
export async function azureWorkloadIdentityToken(
  env: Environment,
  scope: string,
  signal?: AbortSignal,
): Promise<AccessToken> {
  const {
    AZURE_TENANT_ID: tenantId,
    AZURE_CLIENT_ID: clientId,
    AZURE_FEDERATED_TOKEN_FILE: tokenFile,
    AZURE_AUTHORITY_HOST: endpoint,
  } = env;
  if (!tenantId || !clientId || !tokenFile) {
    throw new ArgoError(
      'CONFIG_INVALID',
      'workload identity is not configured: AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_FEDERATED_TOKEN_FILE must be set',
    );
  }
  const form = {
    grant_type: 'client_credentials',
    client_id: clientId,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: (await readFile(tokenFile, 'utf8')).trim(),
    scope,
  };
  const url = azureTokenUrl(endpoint || AZURE_PUBLIC_CLOUD, tenantId);
  return requestOAuthToken(url, form, { timeoutMs: 15_000, signal });
}

/** Sends an OAuth 2 token request. */
export async function requestOAuthToken(
  url: string,
  form: Record<string, string>,
  options: Omit<HttpRequest, 'url' | 'method' | 'body' | 'headers'>,
): Promise<AccessToken> {
  const response = await sendRequest({
    ...options,
    url,
    method: 'POST',
    maxRedirects: 0,
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
  if (response.status < 200 || response.status > 299) throw await oauthError(response);
  const body = await readJsonObject(response);
  const token = getString(body, 'access_token') ?? '';
  if (token === '') throw new ArgoError('UNAUTHENTICATED', 'oauth2: server response missing access_token');
  return { token, expiresAt: Date.now() + Number(body['expires_in'] ?? 3600) * 1000 };
}

async function oauthError(response: HttpResponse): Promise<ArgoError> {
  const code = response.status < 500 ? 'UNAUTHENTICATED' : 'UNAVAILABLE';
  const text = await readErrorText(response);
  try {
    const body = parseJsonObject(text);
    const error = getString(body, 'error');
    const description = getString(body, 'error_description');
    if (error) return new ArgoError(code, `oauth2: "${error}"${description ? ` "${description}"` : ''}`);
  } catch {
    // Not JSON: show the text.
  }
  return new ArgoError(code, `oauth2: cannot fetch token: ${response.statusText}\nResponse: ${text}`);
}
