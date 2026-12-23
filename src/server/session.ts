/** `session.SessionService`: logins of local users, and who the user is. */
import { randomUUID } from 'node:crypto';
import { groupsOf, stringClaim, usernameOf } from '../auth/index.ts';
import { errorMessage } from '../errors.ts';
import type { messages, ServerCall, ServerExtra, SessionService } from '../rpc/index.ts';
import { StatusError } from '../settings/index.ts';
import { isLoggedIn } from './authentication.ts';
import type { ServerContext } from './context.ts';

/** Options of {@link SessionServer}. */
export interface SessionServerOptions {
  /** Refuses logins when too many run at once, see `createLoginLimiter`. */
  readonly limitLogins?: () => () => void;
  /** Counts logins of local users. */
  readonly onLogin?: (result: 'success' | 'failure') => void;
}

const refused = (message: string): StatusError => new StatusError('Unauthenticated', message);

/** Implements the service. */
export class SessionServer implements SessionService<ServerExtra> {
  readonly #context: Pick<ServerContext, 'access' | 'logger' | 'sessions' | 'settings'>;
  readonly #options: SessionServerOptions;

  constructor(
    context: Pick<ServerContext, 'access' | 'logger' | 'sessions' | 'settings'>,
    options: SessionServerOptions = {},
  ) {
    this.#context = context;
    this.#options = options;
  }

  async create(request: messages.SessionCreateRequest): Promise<messages.SessionResponse> {
    const { onLogin } = this.#options;
    const logger = this.#context.logger.with({ username: request.username ?? '', 'login.type': 'local' });
    try {
      const token = await this.#login(request);
      onLogin?.('success');
      logger.info('Login successful');
      return { token };
    } catch (error) {
      onLogin?.('failure');
      logger.warn('Login failed', { error: errorMessage(error) });
      throw error;
    }
  }

  async #login({ username = '', password = '', token = '' }: messages.SessionCreateRequest): Promise<string> {
    const { sessions, settings } = this.#context;
    const release = this.#options.limitLogins?.();
    try {
      if (token !== '')
        throw refused('token-based session creation no longer supported. please upgrade argocd cli to v0.7+');
      if (username === '' || password === '') throw refused('no credentials supplied');
      await sessions.verifyPassword(username, password);
      const lifetime = Math.trunc(settings.getSettings().userSessionDurationMs / 1000);
      return sessions.create(`${username}:login`, lifetime, randomUUID());
    } finally {
      release?.();
    }
  }

  /** The REST API deletes the cookie; tokens of local users are revoked by `/auth/logout`. */
  async delete(): Promise<messages.SessionResponse> {
    return { token: '' };
  }

  async getUserInfo(
    _request: messages.GetUserInfoRequest,
    call: ServerCall,
  ): Promise<messages.GetUserInfoResponse> {
    const { claims } = call;
    return {
      loggedIn: isLoggedIn(call),
      username: usernameOf(claims),
      iss: stringClaim(claims ?? {}, 'iss'),
      groups: groupsOf(claims ?? {}, this.#context.access.scopes),
    };
  }
}
