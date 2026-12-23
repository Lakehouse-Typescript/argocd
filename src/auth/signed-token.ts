/** Signed tokens of a provider, read as strictly as the library that the original uses. */
import { quote } from '../gotemplate/strconv.ts';
import { isObject, own, parseJson, stringifyJson } from '../json/index.ts';
import { decodeBase64Url } from './base64url.ts';
import type { Claims } from './claims.ts';
import { invalid } from './id-token.ts';

/** A token whose signature was not checked yet. */
export interface SignedToken {
  readonly algorithm: string;
  /** Which key signed it; empty when it does not say. */
  readonly keyId: string;
  /** Needs a reader that knows certain extensions, of which there are none for these tokens. */
  readonly isCritical: boolean;
  /** The claims as JSON. */
  readonly payload: string;
  /** What the signature is for. */
  readonly signedText: string;
  readonly signature: Buffer;
}

/** Takes a token apart. Throws UNAUTHENTICATED when it is no token or not signed with one of the algorithms. */
export function parseSigned(text: string, algorithms: readonly string[]): SignedToken {
  const compact = text.replace(/\s/g, '');
  if (compact === '') throw invalid('go-jose/go-jose: empty input');
  const [head = '', body = '', tail = '', ...more] = compact.split('.', 4);
  if (compact.split('.', 3).length < 3 || more.length > 0)
    throw invalid('go-jose/go-jose: compact JWS format must have three parts');
  const json = decodeBase64Url(head).toString('utf8');
  const payload = decodeBase64Url(body).toString('utf8');
  const signature = decodeBase64Url(tail);

  const header = json === '' ? {} : readHeader(json);
  const alg = own(header, 'alg');
  const algorithm = typeof alg === 'string' ? alg : '';
  if (!algorithms.includes(algorithm)) {
    const expected = algorithms.map((name) => quote(name)).join(' ');
    throw invalid(`unexpected signature algorithm ${quote(algorithm)}; expected [${expected}]`);
  }
  const keyId = own(header, 'kid') ?? '';
  if (typeof keyId !== 'string') {
    const type = Array.isArray(keyId) ? 'array' : isObject(keyId) ? 'object' : typeof keyId;
    const reason = `json: cannot unmarshal ${type} into Go value of type string`;
    throw invalid(`failed to unmarshal key ID: ${reason}: ${quote(stringifyJson(keyId))}`);
  }
  return {
    algorithm,
    keyId,
    isCritical: hasUnknownExtension(header),
    payload,
    signedText: `${head}.${body}`,
    signature,
  };
}

function readHeader(json: string): Claims {
  let header: unknown;
  try {
    header = parseJson(json);
  } catch {
    // Reported together with everything else that is no object.
  }
  if (!isObject(header)) throw invalid('go-jose/go-jose: invalid protected header');
  return header;
}

/** `b64` is the only extension that the original knows, and tokens that make use of it have no plain form. */
function hasUnknownExtension(header: Claims): boolean {
  const critical = own(header, 'crit') ?? [];
  return !Array.isArray(critical) || critical.some((name) => name !== 'b64') || own(header, 'b64') === false;
}
