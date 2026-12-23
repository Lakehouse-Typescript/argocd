/** Signatures for requests to AWS (Signature Version 4), in headers or in a URL. */
import { createHash, createHmac } from 'node:crypto';
import { queryEscape } from '../gotemplate/url.ts';
import { compareStrings } from '../json/index.ts';

/** Keys of an AWS identity. */
export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** For temporary keys. */
  readonly sessionToken?: string | undefined;
  /** When temporary keys expire, in milliseconds since 1970. */
  readonly expiresAt?: number | undefined;
}

/** What a signature is valid for. */
export interface SignatureScope {
  readonly region: string;
  /** The name of the service, for example `sts`. */
  readonly service: string;
  readonly date: Date;
}

type Headers = Readonly<Record<string, string>>;

const ALGORITHM = 'AWS4-HMAC-SHA256';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();

/** The time in the notation of signatures, for example `20150830T123600Z`. */
const signatureTime = (date: Date): string => date.toISOString().replace(/[-:]|\.[0-9]+/g, '');

const scopeText = ({ region, service, date }: SignatureScope): string =>
  `${signatureTime(date).slice(0, 8)}/${region}/${service}/aws4_request`;

/** Adds the headers that sign a POST request. The names of `headers` must be in lower case. */
export function signRequest(
  url: URL,
  headers: Headers,
  body: string,
  credentials: AwsCredentials,
  scope: SignatureScope,
): Record<string, string> {
  const { accessKeyId, sessionToken } = credentials;
  const signed: Record<string, string> = {
    ...headers,
    host: url.host,
    'x-amz-date': signatureTime(scope.date),
    ...(sessionToken && { 'x-amz-security-token': sessionToken }),
  };
  const names = signedNames(signed);
  const query = encodeQuery([...url.searchParams]);
  const signature = sign({ method: 'POST', url, query, headers: signed, body }, credentials, scope);
  const authorization = `${ALGORITHM} Credential=${accessKeyId}/${scopeText(scope)}, SignedHeaders=${names}, Signature=${signature}`;
  return { ...signed, authorization };
}

/** A URL that lets anybody send this GET request for some seconds, if they also send the same headers. */
export function presignUrl(
  url: URL,
  headers: Headers,
  expiresSeconds: number,
  credentials: AwsCredentials,
  scope: SignatureScope,
): string {
  const { accessKeyId, sessionToken } = credentials;
  const signed = { ...headers, host: url.host };
  const query = encodeQuery([
    ...url.searchParams,
    ['X-Amz-Algorithm', ALGORITHM],
    ['X-Amz-Credential', `${accessKeyId}/${scopeText(scope)}`],
    ['X-Amz-Date', signatureTime(scope.date)],
    ['X-Amz-Expires', String(expiresSeconds)],
    ...(sessionToken ? [['X-Amz-Security-Token', sessionToken] as const] : []),
    ['X-Amz-SignedHeaders', signedNames(signed)],
  ]);
  const signature = sign({ method: 'GET', url, query, headers: signed, body: '' }, credentials, scope);
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature}`;
}

interface CanonicalRequest {
  readonly method: string;
  readonly url: URL;
  readonly query: string;
  readonly headers: Headers;
  readonly body: string;
}

function sign(request: CanonicalRequest, credentials: AwsCredentials, scope: SignatureScope): string {
  const { method, url, query, headers, body } = request;
  const canonical = [
    method,
    // The services expect that the path is escaped twice.
    url.pathname.replace(/[^A-Za-z0-9\-._~/]/g, escapeAscii),
    query,
    ...sortedNames(headers).map((name) => `${name}:${(headers[name] ?? '').trim().replace(/ {2,}/g, ' ')}`),
    '',
    signedNames(headers),
    sha256(body),
  ].join('\n');
  const text = [ALGORITHM, signatureTime(scope.date), scopeText(scope), sha256(canonical)].join('\n');
  const key = scopeText(scope).split('/').reduce<string | Buffer>(hmac, `AWS4${credentials.secretAccessKey}`);
  return hmac(key, text).toString('hex');
}

const escapeAscii = (char: string): string => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;

const sortedNames = (headers: Headers): string[] => Object.keys(headers).sort(compareStrings);
const signedNames = (headers: Headers): string => sortedNames(headers).join(';');

const encodeQuery = (parameters: readonly (readonly [string, string])[]): string =>
  parameters
    .toSorted(([a], [b]) => compareStrings(a, b))
    .map(([name, value]) => `${queryEscape(name)}=${queryEscape(value)}`.replaceAll('+', '%20'))
    .join('&');
