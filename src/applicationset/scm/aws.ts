/** Signed requests to the APIs of AWS, with the credentials that the environment of the controller offers. */
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { retry } from '../../async.ts';
import { ArgoError, isArgoError, withContext } from '../../errors.ts';
import type { Environment } from '../../git/env.ts';
import { compareStrings, getString, parseJson, stringifyJson } from '../../json/index.ts';
import { answerJson, isEmptyAnswer, requestText, type ScmAnswer } from './http.ts';

/** Keys of an AWS identity. */
export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** For temporary keys. */
  readonly sessionToken?: string | undefined;
}

/** A service of AWS. */
export interface AwsService {
  /** The name in host names and signatures. */
  readonly name: string;
  /** The name in error messages. */
  readonly label: string;
  /** Put before the operation in the header `X-Amz-Target`. */
  readonly target: string;
}

/** Options of {@link AwsClient}. */
export interface AwsClientOptions {
  /** By default the region of the environment. */
  readonly region?: string | undefined;
  /** A role to assume with the credentials of the environment. */
  readonly role?: string | undefined;
  readonly env: Environment;
  readonly signal: AbortSignal | undefined;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();

/** Adds the headers that sign a POST request (Signature Version 4). `path` is `/` for all services used here. */
export function signRequest(
  url: URL,
  headers: Readonly<Record<string, string>>,
  body: string,
  { accessKeyId, secretAccessKey, sessionToken }: AwsCredentials,
  scope: { readonly region: string; readonly service: string; readonly date: Date },
): Record<string, string> {
  const time = scope.date.toISOString().replace(/[-:]|\.[0-9]+/g, '');
  const day = time.slice(0, 8);
  const signed: Record<string, string> = {
    ...headers,
    host: url.host,
    'x-amz-date': time,
    ...(sessionToken && { 'x-amz-security-token': sessionToken }),
  };
  const names = Object.keys(signed).sort(compareStrings);
  const canonical = [
    'POST',
    url.pathname,
    url.search.slice(1),
    ...names.map((name) => `${name}:${(signed[name] ?? '').trim()}`),
    '',
    names.join(';'),
    sha256(body),
  ].join('\n');
  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const text = ['AWS4-HMAC-SHA256', time, credentialScope, sha256(canonical)].join('\n');
  const key = [day, scope.region, scope.service, 'aws4_request'].reduce<string | Buffer>(
    hmac,
    `AWS4${secretAccessKey}`,
  );
  const signature = hmac(key, text).toString('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { ...signed, authorization };
}

/** Calls operations of AWS services in one region. */
export class AwsClient {
  readonly #options: AwsClientOptions;
  #credentials: Promise<AwsCredentials> | undefined;

  constructor(options: AwsClientOptions) {
    this.#options = options;
  }

  /** Calls an operation. The code of the error is NOT_FOUND when AWS names one of the types in `notFound`. */
  async call(
    service: AwsService,
    operation: string,
    input: object,
    notFound: readonly string[] = [],
  ): Promise<unknown> {
    const target = {
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': `${service.target}.${operation}`,
    };
    this.#credentials ??= this.#findCredentials();
    const call = this.#credentials.then((credentials) =>
      this.#send(service.name, target, stringifyJson(input), credentials, notFound),
    );
    const answer = await withContext(`operation error ${service.label}: ${operation}`, call);
    return isEmptyAnswer(answer) ? undefined : answerJson(answer);
  }

  get #region(): string {
    const { region, env } = this.#options;
    const found = region || env['AWS_REGION'] || env['AWS_DEFAULT_REGION'] || '';
    if (!/^[a-z0-9-]+$/.test(found))
      throw new ArgoError('CONFIG_INVALID', 'Invalid Configuration: Missing Region');
    return found;
  }

  /** The address of a service, which the environment can replace. */
  #endpoint(service: string): string {
    const { env } = this.#options;
    const region = this.#region;
    const names: Record<string, string> = { tagging: 'RESOURCE_GROUPS_TAGGING_API' };
    const custom =
      env[`AWS_ENDPOINT_URL_${names[service] ?? service.toUpperCase()}`] || env['AWS_ENDPOINT_URL'];
    const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    return custom || `https://${service}.${region}.${domain}/`;
  }

  /** Sends a request, again when AWS is overloaded. Without credentials it is not signed. */
  #send(
    service: string,
    headers: Readonly<Record<string, string>>,
    body: string,
    credentials: AwsCredentials | undefined,
    notFound: readonly string[] = [],
  ): Promise<ScmAnswer> {
    const url = new URL(this.#endpoint(service));
    const { signal } = this.#options;
    const attempt = async (): Promise<ScmAnswer> => {
      const scope = { region: this.#region, service, date: new Date() };
      const signed = credentials ? signRequest(url, headers, body, credentials, scope) : headers;
      const answer = await requestText({ url: url.href, method: 'POST', headers: signed, body, signal });
      if (answer.status !== 200) throw describeError(answer, notFound);
      return answer;
    };
    const isRetryable = (error: unknown): boolean => isArgoError(error, 'UNAVAILABLE');
    return retry(attempt, { attempts: 3, delayMs: 500, factor: 2, isRetryable, signal });
  }

  async #findCredentials(): Promise<AwsCredentials> {
    const { role } = this.#options;
    const credentials = await withContext('failed to retrieve credentials', this.#ownCredentials());
    if (!role) return credentials;
    const query = { Action: 'AssumeRole', RoleArn: role, RoleSessionName: sessionName() };
    return withContext('failed to refresh cached credentials', this.#askTokenService(query, credentials));
  }

  /** The identity of the pod or the node, in the order in which the AWS SDK looks for it. */
  async #ownCredentials(): Promise<AwsCredentials> {
    const { env, signal } = this.#options;
    const accessKeyId = env['AWS_ACCESS_KEY_ID'] || env['AWS_ACCESS_KEY'];
    const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'] || env['AWS_SECRET_KEY'];
    if (accessKeyId && secretAccessKey)
      return { accessKeyId, secretAccessKey, sessionToken: env['AWS_SESSION_TOKEN'] };
    const tokenFile = env['AWS_WEB_IDENTITY_TOKEN_FILE'];
    const RoleArn = env['AWS_ROLE_ARN'];
    if (tokenFile && RoleArn) {
      const WebIdentityToken = await readFile(tokenFile, 'utf8');
      const RoleSessionName = env['AWS_ROLE_SESSION_NAME'] || sessionName();
      return this.#askTokenService({
        Action: 'AssumeRoleWithWebIdentity',
        RoleArn,
        RoleSessionName,
        WebIdentityToken,
      });
    }
    const relative = env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    const containerUrl = relative
      ? `http://169.254.170.2${relative}`
      : env['AWS_CONTAINER_CREDENTIALS_FULL_URI'];
    if (containerUrl) return containerCredentials(containerUrl, env, signal);
    return instanceCredentials(signal);
  }

  async #askTokenService(
    query: Record<string, string>,
    credentials?: AwsCredentials,
  ): Promise<AwsCredentials> {
    const headers = { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' };
    const body = new URLSearchParams({ ...query, Version: '2011-06-15' }).toString();
    const { text } = await withContext(
      `operation error STS: ${query['Action']}`,
      this.#send('sts', headers, body, credentials),
    );
    const read = (name: string): string => new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1] ?? '';
    return complete({
      accessKeyId: read('AccessKeyId'),
      secretAccessKey: read('SecretAccessKey'),
      sessionToken: read('SessionToken'),
    });
  }
}

const sessionName = (): string => `aws-go-sdk-${Date.now()}000000`;

function complete(credentials: AwsCredentials): AwsCredentials {
  if (credentials.accessKeyId === '' || credentials.secretAccessKey === '')
    throw new ArgoError('UNAUTHENTICATED', 'no credentials in the answer');
  return credentials;
}

/** Reads keys from the JSON of a metadata service. */
function readKeys(answer: ScmAnswer): AwsCredentials {
  if (answer.status !== 200)
    throw new ArgoError(
      'UNAUTHENTICATED',
      `no credentials: the metadata service answered ${answer.statusText}`,
    );
  const keys = answerJson(answer);
  return complete({
    accessKeyId: getString(keys, 'AccessKeyId'),
    secretAccessKey: getString(keys, 'SecretAccessKey'),
    sessionToken: getString(keys, 'Token'),
  });
}

const METADATA_TIMEOUT_MS = 5000;

async function containerCredentials(
  url: string,
  env: Environment,
  signal: AbortSignal | undefined,
): Promise<AwsCredentials> {
  const file = env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
  const token = file ? (await readFile(file, 'utf8')).trim() : env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
  const headers = token ? { authorization: token } : {};
  return readKeys(
    await requestText({ url, headers, timeoutMs: METADATA_TIMEOUT_MS, maxRedirects: 0, signal }),
  );
}

const INSTANCE_METADATA = 'http://169.254.169.254/latest';

/** The role of the EC2 instance. */
async function instanceCredentials(signal: AbortSignal | undefined): Promise<AwsCredentials> {
  const ask = (path: string, headers: Record<string, string>, method = 'GET'): Promise<ScmAnswer> =>
    requestText({
      url: `${INSTANCE_METADATA}${path}`,
      method,
      headers,
      timeoutMs: METADATA_TIMEOUT_MS,
      maxRedirects: 0,
      signal,
    });
  return withContext(
    'no EC2 IMDS role found',
    (async () => {
      const { text: token } = await ask(
        '/api/token',
        { 'x-aws-ec2-metadata-token-ttl-seconds': '300' },
        'PUT',
      );
      const headers = { 'x-aws-ec2-metadata-token': token };
      const { status, text } = await ask('/meta-data/iam/security-credentials/', headers);
      const role = text.split('\n')[0]?.trim() ?? '';
      if (status !== 200 || role === '') throw new ArgoError('UNAUTHENTICATED', 'the instance has no role');
      return readKeys(await ask(`/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, headers));
    })(),
  );
}

/** The error of a call that AWS refused. */
function describeError({ status, headers, text }: ScmAnswer, notFound: readonly string[]): ArgoError {
  let type = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? '';
  let message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? '';
  try {
    const body = parseJson(text);
    type = (getString(body, '__type') || type).replace(/^.*#/, '');
    message = getString(body, 'message') || getString(body, 'Message');
  } catch {
    // STS answers with XML.
  }
  const isTemporary =
    status === 429 || status >= 500 || /Throttl|TooManyRequests|RequestLimitExceeded/.test(type);
  const code = notFound.includes(type) ? 'NOT_FOUND' : isTemporary ? 'UNAVAILABLE' : 'PERMISSION_DENIED';
  const context = `https response error StatusCode: ${status}, RequestID: ${headers['x-amzn-requestid'] ?? ''}`;
  return new ArgoError(code, `${context}, api error ${type || 'UnknownError'}: ${message || 'UnknownError'}`);
}
