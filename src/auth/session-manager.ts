/** Sessions of local users and the check of every token that comes with a request. */

import { randomInt, randomUUID } from 'node:crypto';
import { sleep } from '../async.ts';
import { type Environment, EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { getJwtToken } from '../project/roles.ts';
import { type ProjectLookup, projectRoleOf } from '../rbac/project-policy.ts';
import type { Account, AccountCapability } from '../settings/accounts.ts';
import type { ServerSettings } from '../settings/server-settings.ts';
import { StatusError } from '../settings/status-error.ts';
import { type Claims, numberClaim, optionalNumberClaim, stringClaim, userIdentifier } from './claims.ts';
import { TokenExpiredError } from './id-token.ts';
import { ISSUER, parseUnverified, signToken, verifyOwnToken } from './jwt.ts';
import { LoginAttempts } from './login-attempts.ts';
import { hashPassword, verifyPassword } from './password.ts';
import type { OidcProvider } from './provider.ts';
import { TOKEN_VERIFICATION_ERROR } from './sso.ts';
import type { TokenStorage } from './token-storage.ts';

/** The settings that sessions depend on. `SettingsManager` has them. */
export interface SessionSettings {
  getSettings(): ServerSettings;
  /** Throws NOT_FOUND. */
  getAccount(name: string): Account;
}

/** Options of {@link SessionManager}. */
export interface SessionManagerOptions {
  readonly settings: SessionSettings;
  readonly getProject: ProjectLookup;
  readonly storage: TokenStorage;
  /** The provider for single sign-on as long as there is one. */
  readonly getProvider: () => OidcProvider | undefined;
  readonly logger?: Logger;
  readonly env?: Environment;
  /** Replaces the wait that hides how long the check of a password takes. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/** A token that was accepted. */
export interface VerifiedSession {
  readonly claims: Claims;
  /** Replaces the token, whose time is almost over. */
  readonly renewedToken?: string;
}

/** A session of the provider whose time is over. The claims only have the issuer `sso`, for the user interface. */
export class SessionExpiredError extends ArgoError {
  readonly claims: Claims = { iss: 'sso' };

  constructor(cause: unknown) {
    super('UNAUTHENTICATED', TOKEN_VERIFICATION_ERROR, { cause });
    this.name = 'SessionExpiredError';
  }
}

const unauthenticated = (message: string, cause?: unknown): ArgoError =>
  new ArgoError('UNAUTHENTICATED', message, { cause });

const refusedLogin = (message: string): ArgoError => new StatusError('Unauthenticated', message);

/** Does not say what was wrong, as that would tell which users there are. */
const invalidLogin = (): ArgoError => refusedLogin('Invalid username or password');

const MAX_USERNAME = 32;
const MIN_LOGIN_MS = 500;
const MAX_LOGIN_MS = 1000;
/** Sessions of active users are renewed this long before their end. */
const RENEWAL_MS = 5 * 60_000;

/** Which account a token is for, and as what. Old tokens have only the name; those are API tokens. */
function accountOf(subject: string): { name: string; capability: AccountCapability } {
  const [name = '', kind] = subject.split(':');
  return { name, capability: kind === 'login' ? 'login' : 'apiKey' };
}

/** The id under which a token of the provider is revoked. Microsoft calls it `uti`, and Dex has none. */
export const tokenId = (claims: Claims): string =>
  stringClaim(claims, 'jti') || stringClaim(claims, 'uti') || stringClaim(claims, 'at_hash');

/** Issues and checks tokens. */
export class SessionManager {
  readonly #settings: SessionSettings;
  readonly #getProject: ProjectLookup;
  readonly #storage: TokenStorage;
  readonly #getProvider: SessionManagerOptions['getProvider'];
  readonly #logger: Logger;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #attempts: LoginAttempts;
  /** The last login by user name: they run one after the other, or the count of failures would be of no use. */
  readonly #logins = new Map<string, Promise<unknown>>();

  constructor(options: SessionManagerOptions) {
    this.#settings = options.settings;
    this.#getProject = options.getProject;
    this.#storage = options.storage;
    this.#getProvider = options.getProvider;
    this.#logger = options.logger ?? silentLogger;
    this.#sleep = options.sleep ?? sleep;
    this.#attempts = new LoginAttempts(options.env, this.#logger);
  }

  /** Issues a token, for example for the subject `admin:login`. With a lifetime of 0 it never ends. */
  create(subject: string, lifetimeSeconds: number, id: string): string {
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiry = lifetimeSeconds > 0 ? { expiresAt: issuedAt + lifetimeSeconds } : {};
    return signToken({ subject, issuedAt, id, ...expiry }, this.#settings.getSettings().serverSignature);
  }

  /** Checks a token that Argo CD issued. Throws when it is not or no longer valid. */
  parse(token: string): VerifiedSession {
    const claims = verifyOwnToken(token, this.#settings.getSettings().serverSignature);
    const issuedAt = numberClaim(claims, 'iat');
    const subject = userIdentifier(claims);
    const id = stringClaim(claims, 'jti');

    const projectRole = projectRoleOf(subject);
    if (projectRole) {
      const project = this.#getProject(projectRole.project);
      if (project === undefined)
        throw new ArgoError('NOT_FOUND', `appproject.argoproj.io "${projectRole.project}" not found`);
      getJwtToken(project, projectRole.role, { issuedAt, id });
      return { claims };
    }

    const { name, capability } = accountOf(subject);
    const account = this.#settings.getAccount(name);
    if (!account.enabled) throw unauthenticated(`account ${name} is disabled`);
    if (!account.capabilities.includes(capability))
      throw unauthenticated(`account ${name} does not have '${capability}' capability`);
    if (id === '')
      throw unauthenticated('token does not have a unique identifier (jti claim) and cannot be validated');
    if (this.#storage.isRevoked(id)) throw unauthenticated('token is revoked, please re-login');
    if (capability === 'apiKey' && !account.tokens.some((known) => known.id === id))
      throw unauthenticated(`account ${name} does not have token with id ${id}`);
    if (account.passwordMtime && issuedAt * 1000 < account.passwordMtime.getTime())
      throw unauthenticated('account password has changed since token issued');

    const accountClaims = { ...claims, sub: name };
    const expiresAt = optionalNumberClaim(claims, 'exp');
    const isEnding = expiresAt !== undefined && expiresAt * 1000 - Date.now() < RENEWAL_MS;
    if (!isEnding || capability !== 'login') return { claims: accountClaims };
    const renewedToken = this.create(`${name}:login`, expiresAt - issuedAt, randomUUID());
    return { claims: accountClaims, renewedToken };
  }

  /**
   * Checks any token, whether Argo CD or the provider issued it. Throws a {@link SessionExpiredError} for one of the
   * provider whose time is over.
   */
  async verify(token: string, signal?: AbortSignal): Promise<VerifiedSession> {
    const unverified = parseUnverified(token).claims;
    if (stringClaim(unverified, 'iss') === ISSUER) return this.parse(token);

    const provider = this.#getProvider();
    if (provider === undefined) throw unauthenticated('SSO is not configured');
    try {
      const { claims } = await provider.verify(token, this.#settings.getSettings(), signal);
      const id = tokenId(claims);
      if (id !== '' && this.#storage.isRevoked(id)) throw new RevokedError();
      return { claims };
    } catch (error) {
      if (error instanceof RevokedError || signal?.aborted) throw error;
      this.#logger.warn(`Failed to verify session token: ${errorMessage(error)}`);
      if (error instanceof TokenExpiredError) throw new SessionExpiredError(error);
      throw unauthenticated(TOKEN_VERIFICATION_ERROR, error);
    }
  }

  /** Makes a token invalid before its time. */
  revoke(id: string, ttlMs: number, signal?: AbortSignal): Promise<void> {
    return this.#storage.revoke(id, ttlMs, signal);
  }

  /**
   * Checks name and password of a local user. Throws UNAUTHENTICATED when they are wrong and after too many failures,
   * always after about the same time.
   */
  async verifyPassword(username: string, password: string): Promise<void> {
    const previous = this.#logins.get(username);
    const login = (async () => {
      await previous?.catch(() => undefined);
      await this.#login(username, password);
    })();
    this.#logins.set(username, login);
    try {
      await login;
    } finally {
      if (this.#logins.get(username) === login) this.#logins.delete(username);
    }
  }

  async #login(username: string, password: string): Promise<void> {
    if (password === '') throw refusedLogin('Blank passwords are not allowed');
    if (Buffer.byteLength(username) > MAX_USERNAME)
      throw new StatusError('InvalidArgument', `Username is too long (${MAX_USERNAME} bytes max)`);
    const end = performance.now() + randomInt(MIN_LOGIN_MS, MAX_LOGIN_MS);
    try {
      await this.#checkLogin(username, password);
    } finally {
      const rest = end - performance.now();
      if (rest > 0) await this.#sleep(rest);
    }
  }

  async #checkLogin(username: string, password: string): Promise<void> {
    if (this.#attempts.isBlocked(username)) {
      const count = this.#attempts.countOf(username);
      this.#logger.warn(`User ${username} had too many failed logins (${count})`);
      throw invalidLogin();
    }
    const account = await this.#findAccount(username);
    if (!(await verifyPassword(password, account.passwordHash))) {
      this.#attempts.addFailure(username);
      throw invalidLogin();
    }
    if (!account.enabled) throw refusedLogin(`Account ${username} is disabled`);
    if (!account.capabilities.includes('login'))
      throw refusedLogin(`Account ${username} does not have login capability`);
    this.#attempts.addSuccess(username);
  }

  async #findAccount(username: string): Promise<Account> {
    try {
      return this.#settings.getAccount(username);
    } catch (error) {
      // Takes as long as the check of a password, so that nobody can find out which users there are.
      await hashPassword('for_consistent_response_time');
      if (!(error instanceof ArgoError) || error.code !== 'NOT_FOUND') throw error;
      this.#attempts.addFailure(username);
      throw invalidLogin();
    }
  }
}

class RevokedError extends ArgoError {
  constructor() {
    super('UNAUTHENTICATED', 'token is revoked, please re-login');
  }
}

/**
 * Limits how many logins run at once, as each needs much computing time. The returned function throws UNAUTHENTICATED
 * when there are too many; else it returns a function to call at the end.
 */
export function createLoginLimiter(
  env: Environment = process.env,
  logger: Logger = silentLogger,
): () => () => void {
  const read = new EnvironmentReader(env);
  const total = read.integer('ARGOCD_MAX_CONCURRENT_LOGIN_REQUESTS_COUNT', 50);
  const limit = Math.floor(total / (read.integer('ARGOCD_API_SERVER_REPLICAS', 1) || 1));
  let running = 0;
  return () => {
    if (limit === 0) return () => undefined;
    if (running >= limit) {
      logger.warn('Exceeded number of concurrent login requests');
      throw invalidLogin();
    }
    running++;
    let isOver = false;
    return () => {
      if (!isOver) running--;
      isOver = true;
    };
  };
}
