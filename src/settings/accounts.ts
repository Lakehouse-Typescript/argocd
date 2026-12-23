/** Local users: their passwords and API tokens in `argocd-secret`, and what they may do in `argocd-cm`. */
import { errorMessage } from '../errors.ts';
import { withoutEmpty } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { decodeJson, integer, list, parseBool, struct, text } from './go-decode.ts';
import type { Data } from './objects.ts';
import { formatTimestamp, parseTimestamp } from './time.ts';
import { splitList } from './tools.ts';

/** Name of the account that is always there. */
export const ADMIN_USERNAME = 'admin';

/** How an account can be used: `login` in the UI and the CLI, `apiKey` for generated tokens. */
export type AccountCapability = 'login' | 'apiKey';

/** What is stored about an API token. Times are in seconds since 1970. */
export interface AccountToken {
  readonly id: string;
  readonly issuedAt: number;
  /** 0 when it never expires. */
  readonly expiresAt: number;
}

/** A local user. */
export interface Account {
  /** bcrypt hash; empty when no password is set. */
  readonly passwordHash: string;
  /** When the password was last changed. Sessions from before are no longer valid. */
  readonly passwordMtime: Date | undefined;
  readonly enabled: boolean;
  readonly capabilities: readonly AccountCapability[];
  readonly tokens: readonly AccountToken[];
}

const TOKENS = list(struct('settings.Token', { id: text, iat: integer, exp: integer }));

/** Names of the settings of one account. The capabilities of `admin` cannot be changed. */
const keysOf = (name: string) => {
  const prefix = name === ADMIN_USERNAME ? ADMIN_USERNAME : `accounts.${name}`;
  return {
    password: `${prefix}.password`,
    passwordMtime: `${prefix}.passwordMtime`,
    tokens: `${prefix}.tokens`,
    enabled: `${prefix}.enabled`,
    capabilities: name === ADMIN_USERNAME ? undefined : prefix,
  };
};

function parseTokens(value: string): AccountToken[] {
  if (value === '') return [];
  return (decodeJson(value, TOKENS) ?? []).map(({ id = '', iat = 0, exp = 0 }) => ({
    id,
    issuedAt: iat,
    expiresAt: exp,
  }));
}

/** Reads all accounts. Throws CONFIG_INVALID when one is broken in a way that could give or take away access. */
export function parseAccounts(data: Data, secrets: Data, logger: Logger): Map<string, Account> {
  const accounts = new Map([[ADMIN_USERNAME, parseAdmin(data, secrets, logger)]]);
  const names = new Set<string>();
  for (const key of data.keys()) {
    if (!key.startsWith('accounts.')) continue;
    const parts = key.split('.');
    if (parts.length > 3) logger.warn(`Unexpected key ${key} in ConfigMap 'argocd-cm'`);
    else names.add(parts[1] ?? '');
  }
  for (const name of names) accounts.set(name, parseAccount(name, data, secrets, accounts.get(name), logger));
  return accounts;
}

function parseAdmin(data: Data, secrets: Data, logger: Logger): Account {
  const keys = keysOf(ADMIN_USERNAME);
  let enabled = true;
  try {
    enabled = parseBool(data.get(keys.enabled) ?? 'true');
  } catch (error) {
    logger.warn(`ConfigMap has invalid key ${keys.enabled}: ${errorMessage(error)}`);
  }
  let passwordMtime: Date | undefined;
  try {
    passwordMtime = parseTimestamp(secrets.get(keys.passwordMtime) ?? '');
  } catch {
    // The original ignores it; it is set again when the server starts.
  }
  return {
    passwordHash: secrets.get(keys.password) ?? '',
    passwordMtime,
    enabled,
    capabilities: ['login'],
    tokens: parseTokens(secrets.get(keys.tokens) ?? ''),
  };
}

function parseAccount(
  name: string,
  data: Data,
  secrets: Data,
  admin: Account | undefined,
  logger: Logger,
): Account {
  const key = `accounts.${name}`;
  const capabilities: AccountCapability[] = [...(admin?.capabilities ?? [])];
  for (const capability of splitList(data.get(key) ?? '')) {
    if (capability === 'login' || capability === 'apiKey') capabilities.push(capability);
    else logger.warn(`not supported account capability '${capability}' in config map key '${key}'`);
  }
  const enabledText = data.get(`${key}.enabled`);
  const enabled = enabledText === undefined ? (admin?.enabled ?? true) : parseBool(enabledText);
  // `accounts.admin` adds to the capabilities of the admin account and can disable it, but nothing else.
  if (admin) return { ...admin, enabled, capabilities };

  const keys = keysOf(name);
  const mtime = secrets.get(keys.passwordMtime);
  let tokens: AccountToken[] = [];
  try {
    tokens = parseTokens(secrets.get(keys.tokens) ?? '');
  } catch {
    logger.error(`Account '${name}' has invalid token in secret 'argocd-secret'`);
  }
  return {
    passwordHash: secrets.get(keys.password) ?? '',
    passwordMtime: mtime === undefined ? undefined : parseTimestamp(mtime),
    enabled,
    capabilities,
    tokens,
  };
}

/** What must change in `argocd-cm` and `argocd-secret` to store an account. Defaults are not written. */
export function accountChanges(
  name: string,
  account: Account,
  data: Data,
  secrets: Data,
): Record<'data' | 'secrets', Map<string, string | undefined>> {
  const keys = keysOf(name);
  const tokens = account.tokens.map(({ id, issuedAt, expiresAt }) => ({
    id,
    iat: issuedAt,
    ...withoutEmpty({ exp: expiresAt }),
  }));
  const { passwordMtime: mtime } = account;
  return {
    data: changed(data, [
      [keys.enabled, String(account.enabled), 'true'],
      ...(keys.capabilities === undefined
        ? []
        : [[keys.capabilities, account.capabilities.join(','), ''] as const]),
    ]),
    secrets: changed(secrets, [
      [keys.password, account.passwordHash, ''],
      [keys.passwordMtime, mtime === undefined ? '' : formatTimestamp(mtime), ''],
      [keys.tokens, JSON.stringify(tokens), '[]'],
    ]),
  };
}

const changed = (
  current: Data,
  entries: readonly (readonly [key: string, value: string, defaultValue: string])[],
): Map<string, string | undefined> =>
  new Map(
    entries
      .filter(([key, value]) => (current.get(key) ?? '') !== value)
      .map(([key, value, defaultValue]) => [key, value === defaultValue || value === '' ? undefined : value]),
  );
