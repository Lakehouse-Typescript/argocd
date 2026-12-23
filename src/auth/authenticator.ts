/** Finds out who makes a request: the token in it, its check, the user's groups, and new tokens for active users. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ArgoError, errorMessage } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { causeText, StatusError } from '../settings/status-error.ts';
import { sendError } from './answers.ts';
import { type Claims, looksLikeToken, stringClaim, userIdentifier } from './claims.ts';
import { type Cookie, cookiesOf, joinCookies, TOKEN_COOKIE } from './cookies.ts';
import { ISSUER, parseUnverified } from './jwt.ts';
import { SessionExpiredError, type SessionManager, type VerifiedSession } from './session-manager.ts';
import type { SsoClient } from './sso.ts';

/** Where a request can have its token, from the first place to look at to the last. */
export interface Credentials {
  /** The `token` of gRPC metadata. */
  readonly token?: string | undefined;
  /** Values of `Authorization`. */
  readonly authorization?: readonly string[];
  readonly cookies?: readonly Cookie[];
}

/** The outcome for one request. */
export interface Authentication {
  /**
   * The user; `undefined` for nobody. With an error those of a session that is over, which only have the issuer, or of
   * a valid one whose groups could not be read.
   */
  readonly claims?: Claims;
  /** Why there is no valid session. */
  readonly error?: ArgoError;
  /** The error must end the request, unless its method is for everybody. Not so with anonymous access. */
  readonly isRejected: boolean;
  /** A token that the client must use from now on. */
  readonly renewedToken?: string;
}

/** Options of {@link Authenticator}. */
export interface AuthenticatorOptions {
  readonly sessions: SessionManager;
  /** The client for single sign-on as long as it is configured. */
  readonly getSso: () => SsoClient | undefined;
  readonly isAnonymousAllowed: () => boolean;
  readonly logger?: Logger;
}

/** The token of a request; empty when there is none. */
export function findToken({ token, authorization = [], cookies = [] }: Credentials): string {
  if (token !== undefined) return token;
  for (const header of authorization) {
    const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (looksLikeToken(bearer)) return bearer;
  }
  if (!cookies.some(({ name }) => name === TOKEN_COOKIE)) return '';
  try {
    const joined = joinCookies(TOKEN_COOKIE, cookies);
    return looksLikeToken(joined) ? joined : '';
  } catch {
    return '';
  }
}

class InvalidSessionError extends StatusError {
  readonly claims: Claims | undefined;

  constructor(cause: unknown, claims?: Claims) {
    super('Unauthenticated', `invalid session: ${causeText(cause)}`, { cause });
    this.claims = cause instanceof SessionExpiredError ? cause.claims : claims;
  }
}

/** Authenticates requests. */
export class Authenticator {
  readonly #sessions: SessionManager;
  readonly #getSso: AuthenticatorOptions['getSso'];
  readonly #isAnonymousAllowed: () => boolean;
  readonly #logger: Logger;

  constructor({ sessions, getSso, isAnonymousAllowed, logger = silentLogger }: AuthenticatorOptions) {
    this.#sessions = sessions;
    this.#getSso = getSso;
    this.#isAnonymousAllowed = isAnonymousAllowed;
    this.#logger = logger;
  }

  /** Never throws because of a bad token: whether that ends the request depends on what it wants. */
  async authenticate(credentials: Credentials, signal?: AbortSignal): Promise<Authentication> {
    try {
      const { claims, renewedToken } = await this.#session(findToken(credentials), signal);
      return { claims, isRejected: false, ...(renewedToken !== undefined && { renewedToken }) };
    } catch (error) {
      const problem = error instanceof ArgoError ? error : new InvalidSessionError(error);
      if (this.#isAnonymousAllowed()) return { error: problem, isRejected: false };
      const claims = problem instanceof InvalidSessionError ? problem.claims : undefined;
      return { error: problem, isRejected: true, ...(claims && { claims }) };
    }
  }

  async #session(token: string, signal: AbortSignal | undefined): Promise<VerifiedSession> {
    if (token === '') throw new StatusError('Unauthenticated', 'no session information');
    const sso = this.#getSso();
    let session: VerifiedSession;
    try {
      session = await this.#verify(token, sso, signal);
    } catch (error) {
      throw new InvalidSessionError(error);
    }
    if (sso === undefined || stringClaim(session.claims, 'iss') === ISSUER) return session;
    let claims: Claims;
    try {
      claims = await sso.addGroups(session.claims, signal);
    } catch (error) {
      throw new InvalidSessionError(error, session.claims);
    }
    const renewedToken = await this.#refresh(sso, claims);
    if (renewedToken === undefined || renewedToken === token) return { ...session, claims };
    return { claims, renewedToken };
  }

  /** A session that is over goes on when the provider still gives a new token for it. */
  async #verify(
    token: string,
    sso: SsoClient | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VerifiedSession> {
    try {
      return await this.#sessions.verify(token, signal);
    } catch (error) {
      if (!(error instanceof SessionExpiredError) || sso === undefined) throw error;
      const renewedToken = await this.#refresh(sso, parseUnverified(token).claims);
      if (renewedToken === undefined) throw error;
      try {
        const { claims } = await this.#sessions.verify(renewedToken, signal);
        return { claims, renewedToken };
      } catch (problem) {
        this.#logger.warn(`failed to verify refreshed token: ${errorMessage(problem)}`);
        throw error;
      }
    }
  }

  async #refresh(sso: SsoClient, claims: Claims): Promise<string | undefined> {
    try {
      const token = await sso.refreshToken(claims);
      if (token !== undefined)
        this.#logger.info(`refreshed token for subject: ${stringClaim(claims, 'sub')}`);
      return token;
    } catch (error) {
      this.#logger.warn(`failed to refresh token: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * The user of a plain HTTP request, which must have the cookie of the user interface. Answers the request itself and
   * returns `undefined` when there is no valid session.
   */
  async authenticateCookie(
    request: IncomingMessage,
    response: ServerResponse,
    signal?: AbortSignal,
  ): Promise<Claims | undefined> {
    let token: string;
    try {
      token = joinCookies(TOKEN_COOKIE, cookiesOf(request));
    } catch {
      sendError(response, 400, 'Auth cookie not found');
      return undefined;
    }
    let claims: Claims;
    try {
      ({ claims } = await this.#sessions.verify(token, signal));
    } catch {
      sendError(response, 401, 'Invalid token');
      return undefined;
    }
    try {
      return (await this.#getSso()?.addGroups(claims, signal)) ?? claims;
    } catch {
      sendError(response, 401, 'Invalid session');
      return undefined;
    }
  }
}

/** The name to show for a user: the email address for users of a provider. */
export function usernameOf(claims: Claims | undefined): string {
  if (claims === undefined) return '';
  const email = stringClaim(claims, 'iss') === ISSUER ? '' : stringClaim(claims, 'email');
  return email || userIdentifier(claims);
}
