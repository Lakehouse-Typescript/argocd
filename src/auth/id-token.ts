/** The checks of one token of an OpenID Connect provider, apart from its signature. */
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { goTime } from '../gotemplate/time.ts';
import {
  anything,
  decodeJson,
  decodeValue,
  list,
  mapOf,
  type Read,
  type Shape,
  strictText,
  struct,
} from '../settings/go-decode.ts';
import { decodeBase64Url } from './base64url.ts';
import type { Claims } from './claims.ts';

/** A token of the provider that was checked. */
export interface VerifiedToken {
  readonly claims: Claims;
  /** Hash of the access token; it identifies tokens of Dex, which have no id. */
  readonly accessTokenHash: string;
}

/** A valid token whose time is over. */
export class TokenExpiredError extends ArgoError {
  constructor(message: string, options?: ErrorOptions) {
    super('UNAUTHENTICATED', message, options);
    this.name = 'TokenExpiredError';
  }
}

/** Clocks of providers may be ahead by this much. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** An error of a token or of the provider that says why nobody can log in with it. */
export const invalid = (message: string, cause?: unknown): ArgoError =>
  new ArgoError('UNAUTHENTICATED', message, { cause });

/** Adds a context to an error and keeps an expired token recognizable. */
export const wrap = (context: string, error: unknown, separator = ': '): ArgoError => {
  const message = `${context}${separator}${errorMessage(error)}`;
  if (error instanceof TokenExpiredError) return new TokenExpiredError(message, { cause: error });
  return new ArgoError(error instanceof ArgoError ? error.code : 'INTERNAL', message, { cause: error });
};

/** One text or a list of them. The original reads `null` as an empty text, so it is not the same as no audience. */
const AUDIENCE: Shape<string[]> = {
  type: '[]string',
  zero: [],
  readsNull: true,
  read(value) {
    if (value === null) return [''];
    return typeof value === 'string' ? [value] : (decodeValue(value, list(strictText)) ?? []);
  },
};

const ONLY_AUDIENCE = struct('security.jwtWithOnlyAudClaim', { aud: AUDIENCE });

/** The audience of a token that was not checked; `undefined` when it has none. Throws UNAUTHENTICATED. */
export function audienceOf(token: string): string[] | undefined {
  const payload = token.split('.', 2)[1];
  const steps =
    'failed to determine whether the token has an aud claim: failed to determine whether token had an';
  const failure = (reason: string): ArgoError => invalid(`${steps} audience claim: ${reason}`);
  if (payload === undefined) throw failure('malformed jwt: malformed jwt, expected 3 parts got 1');
  let json: string;
  try {
    json = decodeBase64Url(payload).toString('utf8');
  } catch (error) {
    throw failure(`malformed jwt: malformed jwt payload: ${errorMessage(error)}`);
  }
  try {
    return decodeJson(json, ONLY_AUDIENCE)?.aud;
  } catch (error) {
    throw failure(`failed to unmarshal claims: ${errorMessage(error)}`);
  }
}

/** Seconds since 1970, as a number or as a text with one. */
const TIME: Shape<number> = {
  type: 'json.Number',
  zero: 0,
  readsNull: true,
  read(value, _path, decoder) {
    if (value === null) throw invalid('strconv.ParseFloat: parsing "": invalid syntax');
    const isText = typeof value === 'string';
    if (isText && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
      throw invalid(
        `json: cannot unmarshal string ${quote(value)} into Go value of type ${this.type}: invalid syntax`,
      );
    if (!isText && typeof value !== 'number' && typeof value !== 'bigint')
      throw decoder.mismatch(value, [], this.type);
    return Math.trunc(Number(value));
  },
};

const ID_TOKEN = struct('oidc.idToken', {
  iss: strictText,
  sub: strictText,
  aud: AUDIENCE,
  exp: TIME,
  iat: TIME,
  nbf: { ...TIME, readsNull: false },
  nonce: strictText,
  at_hash: strictText,
  _claim_names: mapOf(strictText),
  _claim_sources: mapOf(struct('oidc.claimSource', { endpoint: strictText, access_token: strictText })),
});

const CLAIMS = mapOf(anything);

const GOOGLE = ['https://accounts.google.com', 'accounts.google.com'] as const;

/**
 * Checks the claims of a token whose signature is right.
 * @param audience The client that the token must be for; `undefined` accepts any.
 */
export function checkClaims(json: string, issuer: string, audience: string | undefined): VerifiedToken {
  let claims: Read<typeof ID_TOKEN>;
  try {
    claims = decodeJson(json, ID_TOKEN) ?? {};
  } catch (error) {
    throw wrap('oidc: failed to unmarshal claims', error);
  }
  for (const source of claims._claim_names?.values() ?? []) {
    if (source === '') throw invalid('oidc: failed to obtain source from claim name');
    if (!claims._claim_sources?.has(source)) throw invalid('oidc: source does not exist');
  }

  const { iss = '', aud = [], exp = ZERO_TIME, nbf } = claims;
  // Google leaves out the scheme in some tokens.
  if (iss !== issuer && !(issuer === GOOGLE[0] && iss === GOOGLE[1]))
    throw invalid(
      `oidc: id token issued by a different provider, expected ${quote(issuer)} got ${quote(iss)}`,
    );
  if (audience === '')
    throw invalid('oidc: invalid configuration, clientID must be provided or SkipClientIDCheck must be set');
  if (audience !== undefined && !aud.includes(audience))
    throw invalid(
      `oidc: expected audience ${quote(audience)} got [${aud.map((name) => quote(name)).join(' ')}]`,
    );
  const now = Date.now();
  if (exp * 1000 < now)
    throw new TokenExpiredError(`oidc: token is expired (Token Expiry: ${timeText(exp)})`);
  if (nbf !== undefined && now + CLOCK_SKEW_MS < nbf * 1000)
    throw invalid(
      `oidc: current time ${goText(new Date(now))} before the nbf (not before) time: ${timeText(nbf)}`,
    );
  return {
    claims: Object.fromEntries(decodeJson(json, CLAIMS) ?? []),
    accessTokenHash: claims.at_hash ?? '',
  };
}

/** Year 1, the time that Go programs use for a missing one. */
const ZERO_TIME = -62_135_596_800;

/** How Go prints a time. */
const goText = (time: Date): string => goTime(time).format('2006-01-02 15:04:05.999999999 -0700 MST');

function timeText(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : goText(date);
}
