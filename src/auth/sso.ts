/** Login through an OpenID Connect provider, either the bundled Dex or another one. */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ArgoError, errorMessage } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ServerSettings } from '../settings/server-settings.ts';
import { escapeHtml, redirect, sendError } from './answers.ts';
import { type Claims, stringClaim, userIdentifier } from './claims.ts';
import { cookiesOf, setTokenCookie, TOKEN_COOKIE } from './cookies.ts';
import { type DexConnection, dexClientOptions } from './dex.ts';
import { EncryptedCache, type SharedCache } from './encrypted-cache.ts';
import { createSender, type SendRequest } from './http-client.ts';
import { ISSUER } from './jwt.ts';
import { isAllowedUrl, type LoginState, randomText, saveLoginState, takeLoginState } from './login-state.ts';
import {
  authorizationUrl,
  challengeParameters,
  createVerifier,
  type OAuthFlow,
  type OAuthToken,
  type Parameters,
  TokenClient,
} from './oauth2.ts';
import { type OidcSession, parseSession, serializeSession } from './oidc-session.ts';
import { OidcProvider } from './provider.ts';
import { cacheKeys, remainingMs, UserGroups } from './user-groups.ts';

/** Options of {@link SsoClient}. */
export interface SsoClientOptions {
  /** The settings at the time when the client is made. Make a new client when they change. */
  readonly settings: ServerSettings;
  /** Path of the user interface. */
  readonly baseHref: string;
  readonly cache: SharedCache;
  /** Where the bundled Dex is. Only used when the settings have no other provider. */
  readonly dex?: DexConnection;
  /** Sends requests to the provider; by default over the network. */
  readonly send?: SendRequest;
  readonly env?: Environment;
  readonly logger?: Logger;
}

const DEFAULT_SCOPES = ['openid', 'profile', 'email', 'groups'];
/** Makes Dex tell which user of which connector logged in. */
const FEDERATED_SCOPE = 'federated:id';

/** What users see when a token is no good. The log has the reason. */
export const TOKEN_VERIFICATION_ERROR = 'failed to verify the token';

const WRONG_RETURN_URL =
  'Invalid redirect URL: the protocol and host (including port) must match and the path must be within allowed URLs if provided';

/** A login that failed with the HTTP status and the text to answer with. */
class LoginError extends Error {
  readonly status: number;
  /** For the log, if that may know more than the user. */
  readonly reason: string;

  constructor(status: number, message: string, reason = message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** Runs one step of a login and answers with a status when it fails. */
async function step<T>(status: number, work: () => T | Promise<T>, context = ''): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new LoginError(status, context === '' ? errorMessage(error) : `${context}: ${errorMessage(error)}`);
  }
}

/** The handlers of `/auth/login` and `/auth/callback`, and what sessions of the provider need later on. */
export class SsoClient {
  readonly provider: OidcProvider;
  readonly #settings: ServerSettings;
  readonly #baseHref: string;
  readonly #cache: EncryptedCache;
  readonly #tokens: TokenClient;
  readonly #groups: UserGroups;
  readonly #logger: Logger;
  readonly #isSecure: boolean;
  readonly #readAssertion: () => Promise<string>;
  /** Refreshes by session. Two at once would fail with providers that accept a refresh token only once. */
  readonly #refreshes = new Map<string, Promise<string | undefined>>();

  /** Throws when the settings have no valid URL. */
  constructor(options: SsoClientOptions) {
    const { settings, baseHref, cache, dex, env = process.env, logger = silentLogger } = options;
    const usesDex = settings.dexConfig !== '' && settings.oidcConfigRaw === '';
    const send =
      options.send ?? createSender(usesDex && dex ? dexClientOptions(dex) : { tls: settings.oidcTls });
    logger.info(`Creating client app (${settings.oauth2ClientId})`);
    this.#settings = settings;
    this.#baseHref = baseHref;
    this.#cache = new EncryptedCache(cache, settings.serverEncryptionKey);
    this.#tokens = new TokenClient(send);
    this.#logger = logger;
    this.#isSecure = settings.redirectUrl.startsWith('https:');
    this.#readAssertion = assertionReader(env);
    this.provider = new OidcProvider(settings.issuerUrl, { send, logger });
    this.#groups = new UserGroups({ settings, provider: this.provider, send, cache: this.#cache, logger });
  }

  /** Sends the user to the login page of the provider. */
  async handleLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = await this.#startLogin(request, response);
      redirect(request, response, url);
    } catch (error) {
      this.#fail(response, error, 'Failed to initiate login flow');
    }
  }

  async #startLogin(request: IncomingMessage, response: ServerResponse): Promise<string> {
    const settings = this.#settings;
    const { responseTypes } = await step(500, () => this.provider.getMetadata());
    const flow = await step(500, () => this.#flowTo(this.#redirectUrlFor(request)));
    const returnUrl = (await formOf(request)).get('return_url') ?? '';
    if (!isAllowedUrl(returnUrl, [settings.url, ...settings.additionalUrls]))
      throw new LoginError(400, WRONG_RETURN_URL);
    const verifier = settings.oidcConfig?.enablePKCEAuthentication ? createVerifier() : '';
    const parameters = { ...this.#loginParameters(), ...(verifier !== '' && challengeParameters(verifier)) };
    const state = { returnUrl: returnUrl || this.#baseHref, verifier };
    const nonce = await step(500, () => saveLoginState(response, state, this.#stateOptions));
    if (responseTypes.includes('code')) {
      this.#logger.info('Performing authorization_code flow login');
      return authorizationUrl(flow, nonce, parameters);
    }
    this.#logger.info('Performing implicit flow login');
    return authorizationUrl(flow, nonce, { ...parameters, response_type: 'id_token', nonce: randomText() });
  }

  get #stateOptions() {
    return { encryptionKey: this.#settings.serverEncryptionKey, isSecure: this.#isSecure };
  }

  #loginParameters(): Parameters {
    const { oidcConfig, dexAuthConnectorId } = this.#settings;
    const claims = oidcConfig?.requestedIDTokenClaims;
    const domainHint = oidcConfig?.domainHint?.trim() ?? '';
    return {
      ...(claims && claims.size > 0 && { claims: claimsParameter(claims) }),
      ...(domainHint !== '' && { domain_hint: domainHint }),
      ...(dexAuthConnectorId !== '' && { connector_id: dexAuthConnectorId }),
    };
  }

  #redirectUrlFor(request: IncomingMessage): string {
    const settings = this.#settings;
    try {
      return settings.redirectUrlForRequest(request.headers.host ?? '', request.url ?? '');
    } catch (error) {
      this.#logger.warn(
        `Unable to find ArgoCD URL from request, falling back to configured redirect URI: ${errorMessage(error)}`,
      );
      return settings.redirectUrl;
    }
  }

  async #flowTo(redirectUrl: string): Promise<OAuthFlow> {
    const settings = this.#settings;
    const { authorizationEndpoint, tokenEndpoint } = await this.provider.getMetadata();
    const client = { id: settings.oauth2ClientId, secret: settings.oauth2ClientSecret };
    return { client, authorizationEndpoint, tokenEndpoint, redirectUrl, scopes: this.#scopes };
  }

  get #scopes(): readonly string[] {
    const { oidcConfig, isDexConfigured } = this.#settings;
    if (oidcConfig) return oidcConfig.requestedScopes?.length ? oidcConfig.requestedScopes : DEFAULT_SCOPES;
    return isDexConfigured ? [...DEFAULT_SCOPES, FEDERATED_SCOPE] : [];
  }

  /** Receives the user from the provider, stores the session in cookies and goes back to the user interface. */
  async handleCallback(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const logger = this.#logger.with({ 'login.type': 'sso' });
    try {
      const redirectUrl = this.#redirectUrlFor(request);
      const flow = await step(500, () => this.#flowTo(redirectUrl));
      const form = await formOf(request);
      const problem = form.get('error') ?? '';
      if (problem !== '') {
        const description = form.get('error_description') ?? '';
        const text = `${escapeHtml(problem)}: ${escapeHtml(description)}`;
        throw new LoginError(400, text, `${problem}: ${description}`);
      }
      const nonce = form.get('state') ?? '';
      const code = form.get('code') ?? '';
      if (code === '') return await this.#finishImplicitFlow(request, response, nonce);
      const { returnUrl, verifier } = await step(400, () => this.#takeState(request, response, nonce));
      const token = await this.#exchange(flow, code, verifier);
      const claims = await this.#keepSession(response, redirectUrl, token);
      logger.info('Web login successful', {
        username: userIdentifier(claims),
        claims: stringifyJson(claims),
      });
      redirect(request, response, returnUrl);
    } catch (error) {
      this.#fail(response, error, 'Failed to finish login flow', logger);
    }
  }

  #takeState(request: IncomingMessage, response: ServerResponse, nonce: string): LoginState {
    const { url, additionalUrls } = this.#settings;
    const state = takeLoginState(response, cookiesOf(request), nonce, {
      ...this.#stateOptions,
      allowedUrls: [url, this.#baseHref, ...additionalUrls],
      logger: this.#logger,
    });
    return { ...state, returnUrl: state.returnUrl || this.#baseHref };
  }

  async #exchange(flow: OAuthFlow, code: string, verifier: string): Promise<OAuthToken> {
    const { oidcConfig } = this.#settings;
    let parameters: Parameters = {};
    if (oidcConfig?.azure?.useWorkloadIdentity) {
      parameters = {
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: await step(500, this.#readAssertion, 'failed to generate client assertion'),
      };
    }
    if (oidcConfig?.enablePKCEAuthentication) parameters = { ...parameters, code_verifier: verifier };
    return step(500, () => this.#tokens.exchange(flow, code, parameters), 'failed to get token');
  }

  async #keepSession(response: ServerResponse, redirectUrl: string, token: OAuthToken): Promise<Claims> {
    const { idToken } = token;
    if (idToken === undefined) throw new LoginError(500, 'no id_token in token response');
    const { claims } = await this.provider.verify(idToken, this.#settings).catch((error) => {
      throw new LoginError(
        500,
        TOKEN_VERIFICATION_ERROR,
        `failed to verify oidc token: ${errorMessage(error)}`,
      );
    });
    const subject = stringClaim(claims, 'sub');
    // Whoever logs in again wants to see changes of groups at once.
    for (const key of [cacheKeys.userInfo(subject), cacheKeys.graphGroups(subject)])
      await this.#cache
        .delete(key)
        .catch((error) =>
          this.#logger.warn(`failed to invalidate cache for ${subject}: ${errorMessage(error)}`),
        );
    await step(500, async () => {
      await this.#cache.set(cacheKeys.accessToken(subject), token.accessToken, remainingMs(claims));
      const key = cacheKeys.tokens(subject, stringClaim(claims, 'sid'));
      await this.#store(key, { redirectUrl, token, startedAt: new Date() });
    });
    const options = { baseHref: this.#baseHref, isSecure: this.#isSecure };
    try {
      setTokenCookie(response, idToken, options);
    } catch (error) {
      const problem = errorMessage(error);
      throw new LoginError(500, `claims=${stringifyJson(claims)}, err=${problem}`, problem);
    }
    return claims;
  }

  /** Stores a session until its end. Refreshes must not make it longer. */
  async #store(key: string, session: OidcSession): Promise<void> {
    await this.#cache.set(key, serializeSession(session), this.#remainingMs(session));
  }

  #remainingMs({ startedAt }: OidcSession): number {
    const duration = this.#settings.userSessionDurationMs;
    return startedAt === undefined ? duration : startedAt.getTime() + duration - Date.now();
  }

  /** The browser alone has the token in this flow, and only after `#`, so a script has to store it. */
  async #finishImplicitFlow(
    request: IncomingMessage,
    response: ServerResponse,
    nonce: string,
  ): Promise<void> {
    const returnUrl =
      nonce === '' ? '' : (await step(400, () => this.#takeState(request, response, nonce))).returnUrl;
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(implicitFlowPage(returnUrl));
  }

  #fail(response: ServerResponse, error: unknown, otherwise: string, logger = this.#logger): void {
    const { status, message, reason } =
      error instanceof LoginError ? error : { status: 500, message: otherwise, reason: errorMessage(error) };
    logger.warn('Login failed', { error: reason });
    if (response.headersSent) response.destroy();
    else sendError(response, status, message);
  }

  /** Adds the groups of a user that the token does not have. Local users have none. Throws UNAUTHENTICATED. */
  async addGroups(claims: Claims, signal?: AbortSignal): Promise<Claims> {
    return stringClaim(claims, 'iss') === ISSUER ? claims : this.#groups.addTo(claims, signal);
  }

  /** A new token when the current one ends soon and the provider gives one. Throws when the provider refuses. */
  async refreshToken(claims: Claims): Promise<string | undefined> {
    // Dex is never asked for refresh tokens.
    if (this.#settings.oidcConfig === undefined) return undefined;
    if (remainingMs(claims) >= this.#settings.refreshTokenThresholdMs) return undefined;
    const key = cacheKeys.tokens(stringClaim(claims, 'sub'), stringClaim(claims, 'sid'));
    const running = this.#refreshes.get(key) ?? this.#refresh(key).finally(() => this.#refreshes.delete(key));
    this.#refreshes.set(key, running);
    return running;
  }

  async #refresh(key: string): Promise<string | undefined> {
    const stored = await this.#cache.get(key);
    if (stored === undefined) return undefined;
    const session = await within('failed to unmarshal cached oidc token', () => parseSession(stored));
    const { token } = session;
    if (!this.#endsSoon(token)) return token.idToken || undefined;
    const flow = await within('failed to get token source from cached oidc token', () =>
      this.#flowTo(session.redirectUrl),
    );
    const latest = await within('failed to refresh token from source', () =>
      this.#tokens.refresh(flow, token.refreshToken),
    );
    if (this.#remainingMs(session) <= 0) {
      this.#logger.info('session exceeded UserSessionDuration, forcing re-authentication');
      return undefined;
    }
    await this.#store(key, { ...session, token: latest });
    if (latest.idToken === undefined) throw new ArgoError('UNAUTHENTICATED', 'empty id_token');
    return latest.idToken || undefined;
  }

  #endsSoon({ accessToken, expiry }: OAuthToken): boolean {
    if (accessToken === '') return true;
    const margin = this.#settings.refreshTokenThresholdMs || 10_000;
    return expiry !== undefined && !(expiry.getTime() - margin >= Date.now());
  }
}

async function within<T>(context: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new ArgoError('UNAUTHENTICATED', `${context}: ${errorMessage(error)}`, { cause: error });
  }
}

type RequestedClaims = NonNullable<NonNullable<ServerSettings['oidcConfig']>['requestedIDTokenClaims']>;

function claimsParameter(claims: RequestedClaims): string {
  const entries = [...claims].map(([name, claim]) => [
    name,
    claim && {
      ...(claim.essential && { essential: true }),
      ...(claim.value && { value: claim.value }),
      ...(claim.values?.length && { values: claim.values }),
    },
  ]);
  return stringifyJson({ id_token: Object.fromEntries(entries) });
}

const MAX_FORM = 1024 * 1024;

/** The parameters of a request. Those in a form come before those in the URL. */
async function formOf(request: IncomingMessage): Promise<URLSearchParams> {
  const url = request.url ?? '';
  const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  const isForm = /^\s*application\/x-www-form-urlencoded\s*(?:;|$)/i.test(
    request.headers['content-type'] ?? '',
  );
  if (request.method !== 'POST' || !isForm) return new URLSearchParams(query);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM) throw new LoginError(413, 'http: POST too large');
    chunks.push(chunk);
  }
  return new URLSearchParams(`${Buffer.concat(chunks).toString('utf8')}&${query}`);
}

/** Kubernetes renews the file long before the token in it ends, so it may be kept for a while. */
const ASSERTION_TTL_MS = 10 * 60_000;

/** Reads the token of the service account that Azure Workload Identity provides as a file. */
function assertionReader(env: Environment): () => Promise<string> {
  let assertion = '';
  let expiresAt = 0;
  return async () => {
    const file = env.AZURE_FEDERATED_TOKEN_FILE ?? '';
    if (file === '')
      throw new ArgoError(
        'FAILED_PRECONDITION',
        'AZURE_FEDERATED_TOKEN_FILE env variable not found, make sure workload identity is enabled on the cluster',
      );
    if (Date.now() >= expiresAt) {
      try {
        assertion = await readFile(file, 'utf8');
      } catch (cause) {
        throw new ArgoError(
          'FAILED_PRECONDITION',
          'AZURE_FEDERATED_TOKEN_FILE specified file does not exist',
          { cause },
        );
      }
      expiresAt = Date.now() + ASSERTION_TTL_MS;
    }
    return assertion;
  };
}

/** Makes a text safe inside a string of a script. */
const escapeScript = (text: string): string =>
  text.replace(/[\0-\x1f"'`&+/<>\\\u2028\u2029]/g, (char) => {
    if (char === '/' || char === '\\') return `\\${char}`;
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });

const implicitFlowPage = (returnUrl: string): string => `<script>
var hash = window.location.hash.substr(1);
var result = hash.split('&').reduce(function (result, item) {
	var parts = item.split('=');
	result[parts[0]] = parts[1];
	return result;
}, {});
var idToken = result['id_token'];
var state = result['state'];
var returnURL = "${escapeScript(returnUrl)}";
if (state != "" && returnURL == "") {
	window.location.href = window.location.href.split("#")[0] + "?state=" + result['state'] + window.location.hash;
} else if (returnURL != "") {
	document.cookie = "${TOKEN_COOKIE}=" + idToken + "; path=/";
	window.location.href = returnURL;
}
</script>`;
