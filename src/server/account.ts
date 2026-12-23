/** `account.AccountService`: local users, their passwords and API tokens. */
import { randomUUID } from 'node:crypto';
import { RE2JS } from 're2js';
import { hashPassword, ISSUER, numberClaim, stringClaim, userIdentifier } from '../auth/index.ts';
import { errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { compareStrings } from '../json/index.ts';
import { rbacName } from '../project/index.ts';
import { ACTIONS, PROJECT_SCOPED_RESOURCES, projectRoleOf, RESOURCES } from '../rbac/index.ts';
import {
  type AccountService,
  type messages,
  RpcError,
  type ServerCall,
  type ServerExtra,
  Status,
} from '../rpc/index.ts';
import { type Account, StatusError, wrapCause } from '../settings/index.ts';
import type { ServerContext } from './context.ts';

type Context = Pick<ServerContext, 'access' | 'logger' | 'namespace' | 'now' | 'sessions' | 'settings'>;

/** How old the session of a user of a provider may be to change the password of a local user. */
const MAX_SSO_AGE_MS = 5 * 60_000;

/** An error without a special status, as the original has for most problems with accounts. */
const failure = (message: string): RpcError => new RpcError(Status.Unknown, message);

const isLocal = ({ claims = {} }: ServerCall): boolean => stringClaim(claims, 'iss') === ISSUER;

/** Implements the service on top of the settings. */
export class AccountServer implements AccountService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  async updatePassword(
    { name = '', newPassword = '', currentPassword = '' }: messages.UpdatePasswordRequest,
    call: ServerCall,
  ): Promise<messages.UpdatePasswordResponse> {
    const { access, logger, now, sessions, settings } = this.#context;
    const user = userIdentifier(call.claims);
    const updated = name || user;
    if (updated !== user || !isLocal(call)) access.require(call, 'accounts', 'update', name);

    if (isLocal(call)) {
      if (name === '' && projectRoleOf(user))
        throw new StatusError(
          'InvalidArgument',
          `password can only be changed for local users, not user ${quote(user)}`,
        );
      try {
        await sessions.verifyPassword(user, currentPassword);
      } catch (cause) {
        throw new StatusError('InvalidArgument', 'current password does not match', { cause });
      }
    } else if (now() - issuedAt(call) > MAX_SSO_AGE_MS)
      throw failure("SSO token is too old. Please use 'argocd relogin' to get a new token");

    const pattern = settings.getPasswordPattern();
    if (!matches(pattern, newPassword))
      throw failure(`new password does not match the following expression: ${pattern}`);

    const passwordHash = await hashPassword(newPassword);
    await this.#update('failed to update account password', updated, call, (account) => ({
      ...account,
      passwordHash,
      passwordMtime: new Date(now()),
    }));
    logger.info(
      updated === user
        ? `user '${user}' updated password`
        : `user '${user}' updated password of user '${updated}'`,
    );
    return {};
  }

  async canI(
    { resource = '', action = '', subresource = '' }: messages.CanIRequest,
    call: ServerCall,
  ): Promise<messages.CanIResponse> {
    const { access, namespace, settings } = this.#context;
    requireOneOf(ACTIONS, action);
    requireOneOf(RESOURCES, resource);
    // Without the setting, whoever may sync may also roll back.
    const isSync = action === 'rollback' && !settings.isRbacRollbackEnforced();
    const parts = subresource.split('/');
    const [project = '', appNamespace = '', name = ''] = parts;
    const object =
      PROJECT_SCOPED_RESOURCES.has(resource) && namespace !== '' && parts.length === 3
        ? rbacName(namespace, project, appNamespace, name)
        : subresource;
    return { value: access.allows(call, resource, isSync ? 'sync' : action, object) ? 'yes' : 'no' };
  }

  async listAccounts(
    _request: messages.ListAccountRequest,
    call: ServerCall,
  ): Promise<messages.AccountsList> {
    const items = [...this.#context.settings.getAccounts()]
      .filter(([name]) => isOwn(call, name) || this.#context.access.allows(call, 'accounts', 'get', name))
      .map(([name, account]) => toMessage(name, account))
      .sort((a, b) => compareStrings(a.name ?? '', b.name ?? ''));
    return { items };
  }

  async getAccount({ name = '' }: messages.GetAccountRequest, call: ServerCall): Promise<messages.Account> {
    this.#require(call, 'get', name);
    return toMessage(name, this.#context.settings.getAccount(name));
  }

  async createToken(
    { name = '', id = '', expiresIn = 0 }: messages.CreateTokenRequest,
    call: ServerCall,
  ): Promise<messages.CreateTokenResponse> {
    this.#require(call, 'update', name);
    const tokenId = id || randomUUID();
    let token = '';
    const problem = 'failed to update account with new token';
    await this.#update(problem, name, call, (account) => {
      if (account.tokens.some((known) => known.id === tokenId))
        throw failure(`${problem}: account already has token with id '${tokenId}'`);
      if (!account.capabilities.includes('apiKey'))
        throw failure(`${problem}: account '${name}' does not have apiKey capability`);
      token = this.#context.sessions.create(`${name}:apiKey`, expiresIn, tokenId);
      const issuedAt = Math.floor(this.#context.now() / 1000);
      const expiresAt = expiresIn > 0 ? issuedAt + expiresIn : 0;
      return { ...account, tokens: [...account.tokens, { id: tokenId, issuedAt, expiresAt }] };
    });
    return { token };
  }

  async deleteToken(
    { name = '', id = '' }: messages.DeleteTokenRequest,
    call: ServerCall,
  ): Promise<messages.AccountEmptyResponse> {
    this.#require(call, 'update', name);
    await this.#update(`failed to delete account ${name}`, name, call, (account) => {
      const index = account.tokens.findIndex((token) => token.id === id);
      if (index === -1) throw new StatusError('NotFound', `token with id '${id}' does not exist`);
      return { ...account, tokens: account.tokens.toSpliced(index, 1) };
    });
    return {};
  }

  /** Everybody may see and change the account that they logged in with. */
  #require(call: ServerCall, action: string, name: string): void {
    if (!isOwn(call, name)) this.#context.access.require(call, 'accounts', action, name);
  }

  async #update(
    problem: string,
    name: string,
    call: ServerCall,
    change: (account: Account) => Account,
  ): Promise<void> {
    try {
      await this.#context.settings.updateAccount(name, change, call.signal);
    } catch (error) {
      throw error instanceof RpcError ? error : wrapCause(problem, error);
    }
  }
}

const isOwn = (call: ServerCall, name: string): boolean =>
  userIdentifier(call.claims) === name && isLocal(call);

/** When the token of the call was issued, in milliseconds since 1970. */
function issuedAt({ claims }: ServerCall): number {
  if (claims === undefined) throw failure('failed to get issue time: unable to extract token claims');
  try {
    return numberClaim(claims, 'iat') * 1000;
  } catch (error) {
    throw failure(`failed to get issue time: ${errorMessage(error)}`);
  }
}

function matches(pattern: string, password: string): boolean {
  try {
    return RE2JS.compile(pattern).matcher(password).find();
  } catch (error) {
    throw failure(`failed to compile password regex: ${errorMessage(error)}`);
  }
}

function requireOneOf(names: readonly string[], name: string): void {
  if (!names.includes(name))
    throw new StatusError('InvalidArgument', `[${names.join(' ')}] does not contain ${name}`);
}

/** The account without its password. */
const toMessage = (name: string, { enabled, capabilities, tokens }: Account): messages.Account => ({
  name,
  enabled,
  capabilities: [...capabilities],
  tokens: tokens.toSorted((a, b) => b.issuedAt - a.issuedAt),
});
