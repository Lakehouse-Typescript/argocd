/** Logging in with a name and a password, and what tokens say about their user. */
import { type Claims, ISSUER, parseUnverified, stringClaim, userIdentifier } from '../auth/index.ts';
import { own } from '../json/index.ts';
import type { Cli } from './cli.ts';
import type { ApiClient } from './client.ts';
import { testTls } from './dial.ts';

/** Logs in and returns the token. Asks for what is missing. */
export async function passwordLogin(
  cli: Cli,
  client: ApiClient,
  username: string,
  password: string,
): Promise<string> {
  const request = {
    username: username || (await cli.prompt.text('Username')),
    password: password || (await cli.prompt.password()),
  };
  const sessions = client.service('session.SessionService');
  return (await sessions.create(request, { signal: cli.signal })).token ?? '';
}

/** The claims of a token. Throws when it is none. */
export const claimsOf = (token: string): Claims => parseUnverified(token).claims;

/** True when the time of a token has come and is not over yet. */
export function isCurrent(claims: Claims): boolean {
  const now = Date.now() / 1000;
  const time = (name: string): number => Number(own(claims, name) ?? now);
  return now <= time('exp') && now >= time('nbf') && now >= time('iat');
}

/** True for tokens of local users. */
export const isLocalUser = (claims: Claims): boolean => stringClaim(claims, 'iss') === ISSUER;

/** How to call the user of a token. */
export const displayName = (claims: Claims): string =>
  stringClaim(claims, 'email') || stringClaim(claims, 'name') || userIdentifier(claims);

/** The name in a subject such as `admin:login`. */
export const usernameOf = (subject: string): string => subject.split(':', 1)[0] ?? '';

/** What the user has accepted about the encryption of a server. */
export interface AcceptedTls {
  readonly isPlainText: boolean;
  readonly isInsecure: boolean;
}

/** Tests the encryption of a server and asks before it is used without a trusted certificate. */
export async function acceptTls(cli: Cli, address: string): Promise<AcceptedTls> {
  const { plaintext, insecure } = cli.options;
  const { isTls, problem } = await testTls(address, cli.env, cli.signal);
  const proceed = async (warning: string): Promise<true> =>
    (await cli.prompt.confirm(`WARNING: ${warning} (y/n)? `)) || cli.exit(1);
  if (!isTls)
    return {
      isPlainText: plaintext || (await proceed('server is not configured with TLS. Proceed')),
      isInsecure: insecure,
    };
  const isInsecure =
    insecure ||
    (problem !== undefined &&
      (await proceed(`server certificate had error: ${problem}. Proceed insecurely`)));
  return { isPlainText: plaintext, isInsecure };
}
