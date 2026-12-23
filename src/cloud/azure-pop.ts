/**
 * Proof-of-possession tokens of Azure: an access token inside another token that is signed with a key only the caller
 * has, and that names the one cluster it is for.
 */
import { createHash, generateKeyPair, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { ArgoError } from '../errors.ts';
import { stringifyJson } from '../json/index.ts';
import { type AccessToken, signJwt } from './oauth.ts';

const KEY_BITS = 2048;

/** Reads the cluster from claims such as `u=/subscriptions/1,x=y`. The other claims are not used. */
export function clusterOfClaims(text: string): string {
  const fail = (problem: string): ArgoError =>
    new ArgoError('CONFIG_INVALID', `unable to parse PoP claims: ${problem}`);
  if (text.trim() === '') throw fail('failed to parse PoP token claims: no claims provided');
  const claims = new Map<string, string>();
  for (const claim of text.split(',')) {
    const [name = '', value = ''] = claim.split('=').map((part) => part.trim());
    if (name === '' || value === '') {
      throw fail(
        'failed to parse PoP token claims. Ensure the claims are formatted as `key=value` with no extra whitespace',
      );
    }
    claims.set(name, value);
  }
  const cluster = claims.get('u');
  if (cluster !== undefined) return cluster;
  throw fail(
    'required u-claim not provided for PoP token flow. Please provide the ARM ID of the cluster in the format `u=<ARM_ID>`',
  );
}

/** Gets an access token that is bound to a new key, and signs it for the cluster. */
export async function popToken(
  cluster: string,
  request: (form: Record<string, string>) => Promise<AccessToken>,
): Promise<AccessToken> {
  const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', { modulusLength: KEY_BITS });
  const { e = '', n = '' } = publicKey.export({ format: 'jwk' });
  // The thumbprint of the key (RFC 7638).
  const kid = createHash('sha256')
    .update(stringifyJson({ e, kty: 'RSA', n }))
    .digest('base64url');
  const confirmation = Buffer.from(stringifyJson({ kid, xms_ksl: 'sw' })).toString('base64url');
  const { token, expiresAt } = await request({ token_type: 'pop', req_cnf: confirmation });
  const claims = {
    at: token,
    ts: Math.floor(Date.now() / 1000),
    u: cluster,
    cnf: { jwk: { e, kty: 'RSA', n, alg: 'RS256', kid } },
    nonce: randomUUID().replaceAll('-', ''),
  };
  return { token: signJwt({ typ: 'pop', alg: 'RS256', kid }, claims, privateKey), expiresAt };
}
