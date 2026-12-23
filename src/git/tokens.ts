/** Access tokens for repositories from GitHub Apps, Google Cloud and Azure, kept until shortly before they expire. */

import { createHash, type KeyObject } from 'node:crypto';
import { AZURE_PUBLIC_CLOUD, azureAppToken, azureWorkloadIdentityToken } from '../cloud/azure.ts';
import { ExpiringCache } from '../cloud/cache.ts';
import { googleKeyToken } from '../cloud/google-key.ts';
import { type AccessToken, readPrivateKey, signJwt } from '../cloud/oauth.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { getNumber, getString, type JsonObject, parseJsonObject } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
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
const MINUTE = 60_000;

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

/** Fetches and caches tokens. Requests for the same token share one call. */
export class TokenSource {
  readonly #cache = new ExpiringCache<AccessToken>();
  readonly #env: Environment;
  readonly #logger: Logger;
  readonly #azureTokenProvider: AzureTokenProvider;
  readonly #timeoutMs: number;

  constructor(options: TokenSourceOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#logger = options.logger ?? silentLogger;
    this.#timeoutMs = new EnvironmentReader(this.#env).duration('ARGOCD_GIT_REQUEST_TIMEOUT', 15_000);
    this.#azureTokenProvider =
      options.azureTokenProvider ?? ((scope, signal) => azureWorkloadIdentityToken(this.#env, scope, signal));
  }

  /** A token of the app's installation for the owner of the repository. */
  async gitHubApp(app: GitHubApp, signal?: AbortSignal): Promise<string> {
    return wrapped('failed to create GitHub app installation transport', async () => {
      const key = readGitHubKey(app.privateKey);
      const installationId = app.installationId || (await this.#installationId(app, key, signal));
      const { privateKey, appId, baseUrl } = app;
      const cacheKey = `github|${sha256(`${privateKey} ${appId} ${installationId} ${baseUrl}`)}`;
      const fetchToken = (): Promise<AccessToken> => this.#gitHubToken(app, key, installationId, signal);
      return (await this.#cache.get(cacheKey, MINUTE, signal, fetchToken)).token;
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
        const { token } = await this.#cache.get(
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
    const fetchToken = (): Promise<AccessToken> =>
      googleKeyToken(file, { timeoutMs: this.#timeoutMs, signal });
    return (await this.#cache.get(`google|${sha256(credentials)}`, 10_000, signal, fetchToken)).token;
  }

  /** A token for Azure DevOps from the workload identity of the pod. */
  async azureWorkloadIdentity(signal?: AbortSignal): Promise<string> {
    return wrapped('failed to get Azure access token', async () => {
      const fetchToken = (): Promise<AccessToken> => this.#azureTokenProvider(AZURE_DEVOPS_SCOPE, signal);
      return (await this.#cache.get('azure-workload-identity', 5 * MINUTE, signal, fetchToken)).token;
    });
  }

  /** A token for Azure DevOps for a service principal. */
  async azureServicePrincipal(principal: AzureServicePrincipal, signal?: AbortSignal): Promise<string> {
    const { tenantId, clientId, clientSecret } = principal;
    const endpoint = principal.endpoint || AZURE_PUBLIC_CLOUD;
    const minutes = new EnvironmentReader(this.#env).integer(
      'ARGOCD_AZURE_SERVICE_PRINCIPAL_CREDS_EXPIRATION_DURATION',
      59,
    );
    return wrapped('failed to get Azure access token', async () => {
      const cacheKey = `azure|${sha256(`${tenantId} ${clientId} ${clientSecret} ${endpoint}`)}`;
      const fetched = await this.#cache.get(cacheKey, 0, signal, async () => {
        const { tls, proxy } = principal;
        const { token, expiresAt } = await azureAppToken(
          { endpoint, tenantId, clientId },
          { secret: clientSecret },
          AZURE_DEVOPS_SCOPE,
          { timeoutMs: this.#timeoutMs, signal, ...(tls && { tls }), ...(proxy && { proxy }) },
        );
        return { token, expiresAt: Math.min(expiresAt, Date.now() + Math.min(minutes, 59) * MINUTE) };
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
    return (await this.#cache.get(`azure-registry|${host}`, 5 * MINUTE, signal, fetchToken)).token;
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

function gitHubJwt(appId: number, key: KeyObject): string {
  // The clock of GitHub may be a little behind.
  const issued = Math.floor(Date.now() / 1000) - 30;
  return signJwt({ alg: 'RS256', typ: 'JWT' }, { iss: String(appId), exp: issued + 120, iat: issued }, key);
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
