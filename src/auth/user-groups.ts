/** Groups of users whose tokens do not name them: from the provider's user info, or from Microsoft Graph. */
import { ArgoError, errorMessage } from '../errors.ts';
import { getObject, isObject, own, stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { anything, decodeJson, list, mapOf, strictText, struct } from '../settings/go-decode.ts';
import type { ServerSettings } from '../settings/server-settings.ts';
import { type Claims, optionalNumberClaim, stringClaim } from './claims.ts';
import type { EncryptedCache } from './encrypted-cache.ts';
import { type ProviderResponse, type SendRequest, sendFollowingRedirects } from './http-client.ts';
import { parseUnverified } from './jwt.ts';
import type { OidcProvider } from './provider.ts';

/** Names of cache entries, the same as those of the original. */
export const cacheKeys = {
  accessToken: (subject: string): string => `access_token_${subject}`,
  userInfo: (subject: string): string => `userinfo_response_${subject}`,
  graphGroups: (subject: string): string => `azure_groups_overage_response_${subject}`,
  tokens: (subject: string, session: string): string => `oidc_token_${subject}_${session}`,
};

/** Milliseconds until a token ends; negative when that is over or when it does not say. */
export const remainingMs = (claims: Claims): number =>
  (optionalNumberClaim(claims, 'exp') ?? 0) * 1000 - Date.now();

/** Options of {@link UserGroups}. */
export interface UserGroupsOptions {
  readonly settings: ServerSettings;
  readonly provider: OidcProvider;
  readonly send: SendRequest;
  readonly cache: EncryptedCache;
  readonly logger?: Logger;
}

const unauthenticated = (message: string, cause?: unknown): ArgoError =>
  new ArgoError('UNAUTHENTICATED', message, { cause });

const CLAIMS = { ...mapOf(anything), type: 'jwt.MapClaims' };
const GROUP_LIST = list(strictText);
const MEMBER_GROUPS = struct('', { value: GROUP_LIST });

/** Asks for groups with the access token that the user got at login. Answers are kept for a while. */
export class UserGroups {
  readonly #settings: ServerSettings;
  readonly #provider: OidcProvider;
  readonly #send: SendRequest;
  readonly #cache: EncryptedCache;
  readonly #logger: Logger;

  constructor({ settings, provider, send, cache, logger = silentLogger }: UserGroupsOptions) {
    this.#settings = settings;
    this.#provider = provider;
    this.#send = send;
    this.#cache = cache;
    this.#logger = logger;
  }

  /** Returns the claims with the groups that the settings want. Throws UNAUTHENTICATED: the session is then no good. */
  async addTo(claims: Claims, signal?: AbortSignal): Promise<Claims> {
    const config = this.#settings.oidcConfig;
    if (config?.enableUserInfoGroups && config.userInfoPath) return this.#fromUserInfo(claims, signal);
    if (!config?.azure?.enableUserGroupOverageClaim || this.#settings.azureGraphApiEndpoint === '')
      return claims;
    try {
      const groups = await this.#fromGraph(claims, signal);
      return groups.length > 0 ? { ...claims, groups } : claims;
    } catch (error) {
      throw unauthenticated(`error fetching groups from Azure overage claim: ${errorMessage(error)}`, error);
    }
  }

  async #fromUserInfo(claims: Claims, signal: AbortSignal | undefined): Promise<Claims> {
    const userInfo = await this.getUserInfo(claims, signal);
    if (own(claims, 'sub') !== own(userInfo, 'sub'))
      throw unauthenticated(
        "subject of claims from user info endpoint didn't match subject of idToken, see https://openid.net/specs/openid-connect-core-1_0.html#UserInfo",
      );
    return { ...claims, groups: own(userInfo, 'groups') ?? null };
  }

  /** What the provider tells about a user. Throws UNAUTHENTICATED. */
  async getUserInfo(claims: Claims, signal?: AbortSignal): Promise<Claims> {
    const subject = stringClaim(claims, 'sub');
    const cached = await this.#cachedUserInfo(subject);
    if (cached) return cached;
    const accessToken = await this.#accessToken(subject);
    let userInfo: Claims;
    try {
      userInfo = await this.#queryUserInfo(accessToken, signal);
    } catch (error) {
      const isRefused = error instanceof RefusedError;
      const context = isRefused
        ? 'error while querying userinfo endpoint'
        : 'error fetching user info endpoint';
      throw unauthenticated(`${context}: ${errorMessage(error)}`, error);
    }
    const ownTtl = remainingMs(userInfo);
    const ttl = ownTtl < 0 ? remainingMs(claims) : ownTtl;
    const limit = this.#settings.userInfoCacheExpirationMs;
    await this.#cache.set(cacheKeys.userInfo(subject), stringifyJson(userInfo), shorter(ttl, limit));
    return userInfo;
  }

  async #cachedUserInfo(subject: string): Promise<Claims | undefined> {
    try {
      const cached = await this.#cache.get(cacheKeys.userInfo(subject));
      return cached === undefined ? undefined : readClaims(cached);
    } catch (error) {
      this.#logger.error(`reading the cached claims failed (sub=${subject}): ${errorMessage(error)}`);
      return undefined;
    }
  }

  async #accessToken(subject: string): Promise<string> {
    const context = 'error while querying userinfo endpoint';
    let token: string | undefined;
    try {
      token = await this.#cache.get(cacheKeys.accessToken(subject));
    } catch (error) {
      const problem = `could not read accessToken from cache for ${subject}: ${errorMessage(error)}`;
      throw unauthenticated(`${context}: ${problem}`, error);
    }
    if (token === undefined) throw unauthenticated(`${context}: no accessToken for ${subject}`);
    return token;
  }

  async #queryUserInfo(accessToken: string, signal: AbortSignal | undefined): Promise<Claims> {
    const { userInfoBaseUrl, issuerUrl, oidcConfig } = this.#settings;
    const response = await this.#request('failed to query userinfo endpoint of IDP', {
      method: 'GET',
      url: `${userInfoBaseUrl || issuerUrl}${oidcConfig?.userInfoPath ?? ''}`,
      headers: { Authorization: `Bearer ${accessToken}` },
      ...(signal && { signal }),
    });
    if (response.status === 401) throw new RefusedError();
    if (response.contentType === 'application/jwt') {
      try {
        return (await this.#provider.verify(response.body, this.#settings, signal)).claims;
      } catch (error) {
        throw unauthenticated(`user info response in jwt format not valid: ${errorMessage(error)}`, error);
      }
    }
    try {
      return readClaims(response.body);
    } catch (error) {
      throw unauthenticated(`failed to decode response body to struct: ${errorMessage(error)}`, error);
    }
  }

  async #request(context: string, request: Parameters<SendRequest>[0]): Promise<ProviderResponse> {
    try {
      return await sendFollowingRedirects(this.#send, request);
    } catch (error) {
      throw unauthenticated(`${context}: ${errorMessage(error)}`, error);
    }
  }

  /** Microsoft Entra ID leaves groups out of the token when there are more than 200. */
  async #fromGraph(claims: Claims, signal: AbortSignal | undefined): Promise<string[]> {
    const subject = stringClaim(claims, 'sub');
    if (!hasTooManyGroups(claims)) return [];
    this.#logger.info(`Azure AD groups overage claim detected for user ${subject}, resolving via Graph API`);
    const cached = await this.#cachedGraphGroups(subject);
    if (cached) return cached;
    let accessToken: string | undefined;
    try {
      accessToken = await this.#cache.get(cacheKeys.accessToken(subject));
    } catch (error) {
      const problem = `could not read access token from cache for ${subject}: ${errorMessage(error)}`;
      throw unauthenticated(problem, error);
    }
    if (accessToken === undefined)
      throw unauthenticated(`no access token cached for ${subject}, user must re-authenticate`);
    if (!mayReadUser(accessToken))
      throw unauthenticated(
        'access token missing User.Read scope; ensure the User.Read delegated permission is granted on the app registration in Azure AD',
      );
    let groups: string[];
    try {
      groups = await this.#queryGraph(accessToken, signal);
    } catch (error) {
      const problem = `failed to fetch groups from Graph API for ${subject}: ${errorMessage(error)}`;
      throw unauthenticated(problem, error);
    }
    const ttl = shorter(remainingMs(claims), this.#settings.azureGroupsCacheExpirationMs);
    try {
      await this.#cache.set(cacheKeys.graphGroups(subject), stringifyJson(groups), ttl);
    } catch (error) {
      this.#logger.error(`could not cache Azure groups overage response: ${errorMessage(error)}`);
    }
    return groups;
  }

  async #cachedGraphGroups(subject: string): Promise<string[] | undefined> {
    try {
      const cached = await this.#cache.get(cacheKeys.graphGroups(subject));
      return cached === undefined ? undefined : (decodeJson(cached, GROUP_LIST) ?? []);
    } catch (error) {
      this.#logger.warn(`failed to read Azure groups overage cache for ${subject}: ${errorMessage(error)}`);
      return undefined;
    }
  }

  async #queryGraph(accessToken: string, signal: AbortSignal | undefined): Promise<string[]> {
    const { status, body } = await this.#request('graph API request failed', {
      method: 'POST',
      url: `${this.#settings.azureGraphApiEndpoint.replace(/\/$/, '')}/me/getMemberGroups`,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      // Distribution lists have no meaning for permissions.
      body: '{"securityEnabledOnly":true}',
      ...(signal && { signal }),
    });
    if (status !== 200)
      throw unauthenticated(`graph API request failed with status ${status}: ${body.slice(0, 1024)}`);
    try {
      return decodeJson(body, MEMBER_GROUPS)?.value ?? [];
    } catch (error) {
      throw unauthenticated(`failed to decode Graph API response: ${errorMessage(error)}`, error);
    }
  }
}

/** The provider does not accept the access token anymore. */
class RefusedError extends ArgoError {
  constructor() {
    super('UNAUTHENTICATED', 'the provider refused the access token');
  }
}

const readClaims = (json: string): Claims => Object.fromEntries(decodeJson(json, CLAIMS) ?? []);

/** @param limit 0 for none. */
const shorter = (ttl: number, limit: number): number => (limit > 0 && limit < ttl ? limit : ttl);

function hasTooManyGroups(claims: Claims): boolean {
  const names = getObject(claims, '_claim_names');
  return (
    isObject(names) && Object.hasOwn(names, 'groups') && (own(claims, '_claim_sources') ?? null) !== null
  );
}

/** Microsoft Graph needs this scope. Without it the answer would only be "forbidden". */
function mayReadUser(accessToken: string): boolean {
  let scopes: unknown;
  try {
    scopes = own(parseUnverified(accessToken).claims, 'scp');
  } catch {
    return false;
  }
  const names = typeof scopes === 'string' ? scopes.split(/\s+/) : Array.isArray(scopes) ? scopes : [];
  return names.some((name) => typeof name === 'string' && name.toLowerCase() === 'user.read');
}
