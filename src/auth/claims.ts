/** Reading of the claims of a JSON web token. */
import { ArgoError } from '../errors.ts';
import { getObject, isObject, type JsonObject, own } from '../json/index.ts';

/** The payload of a JSON web token. */
export type Claims = JsonObject;

/** A claim that is a string, or the empty string when it is missing or something else. */
export function stringClaim(claims: Claims, name: string): string {
  const value = own(claims, name);
  return typeof value === 'string' ? value : '';
}

/** A claim that is a number with its fraction cut off. Throws an `INVALID_ARGUMENT` error when it is not one. */
export function numberClaim(claims: Claims, name: string): number {
  const value = own(claims, name);
  if (value === undefined) throw new ArgoError('INVALID_ARGUMENT', `token does not have ${name} claim`);
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw new ArgoError('INVALID_ARGUMENT', `${name} '${goText(value)}' is not a number`);
  }
  return Math.trunc(Number(value));
}

/** The text of a value in an error message of the original. */
const goText = (value: unknown): string => (value === null ? '<nil>' : String(value));

/** The time of a numeric claim in seconds since 1970, or undefined when there is no such claim. */
export function optionalNumberClaim(claims: Claims, name: string): number | undefined {
  const value = own(claims, name);
  return typeof value === 'number' || typeof value === 'bigint' ? Math.trunc(Number(value)) : undefined;
}

/** The groups of a user: the strings, alone or in lists, of the claims that `scopes` names. */
export function groupsOf(claims: Claims, scopes: readonly string[]): string[] {
  return scopes.flatMap((scope) => {
    const value = own(claims, scope);
    if (typeof value === 'string') return [value];
    return Array.isArray(value) ? value.filter((group): group is string => typeof group === 'string') : [];
  });
}

/** True when one of the user's groups is in `groups`. */
export function isMember(claims: Claims, groups: readonly string[], scopes: readonly string[]): boolean {
  return groupsOf(claims, scopes).some((group) => groups.includes(group));
}

/** The name that policies use for the user: the user ID that Dex got from its connector, or else the subject. */
export function userIdentifier(claims: Claims | undefined): string {
  if (claims === undefined) return '';
  const federated = getObject(claims, 'federated_claims');
  return (isObject(federated) && stringClaim(federated, 'user_id')) || stringClaim(claims, 'sub');
}

/** True when a text has the three parts of a JSON web token. */
export const looksLikeToken = (text: string): boolean => text.split('.').length >= 3;
