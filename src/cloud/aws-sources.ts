/** Where keys come from without STS: the container, the EC2 instance, or a program. */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import { readUserFile } from '../cli/files.ts';
import { splitWords } from '../cli/shell-words.ts';
import type { Environment } from '../env.ts';
import { ArgoError, errorMessage, isArgoError } from '../errors.ts';
import type { HttpRequest } from '../git/http.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getNumber, getString } from '../json/index.ts';
import { type AwsSurroundings, completeKeys, readTime } from './aws-roles.ts';
import type { AwsCredentials } from './aws-signature.ts';
import { type CloudAnswer, DIRECT, inStep, readAnswer } from './http.ts';

const METADATA_TIMEOUT_MS = 5000;

/** The URL of the credentials that ECS or EKS offers to a container; `undefined` outside of them. */
export function containerUrl(env: Environment): string | undefined {
  const path = env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
  return path ? `http://169.254.170.2${path}` : env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] || undefined;
}

/** Asks a service of the container for its keys. */
export async function containerCredentials(
  url: string,
  { env, send, signal }: AwsSurroundings,
): Promise<AwsCredentials> {
  await checkContainerUrl(url);
  const file = env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
  const token = file ? (await readUserFile(file)).trim() : env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
  if (/[\r\n]/.test(token ?? ''))
    throw new ArgoError('CONFIG_INVALID', 'authorization token contains invalid newline sequence');
  const headers: Record<string, string> = token ? { authorization: token } : {};
  const isLocal = new URL(url).protocol === 'http:';
  const request = { url, headers, timeoutMs: METADATA_TIMEOUT_MS, signal, ...(isLocal && DIRECT) };
  return readKeys(await send(request));
}

/** The container itself, and the services of ECS and EKS. */
const CONTAINER_ADDRESSES = new BlockList();
CONTAINER_ADDRESSES.addSubnet('127.0.0.0', 8);
CONTAINER_ADDRESSES.addAddress('::1', 'ipv6');
CONTAINER_ADDRESSES.addAddress('169.254.170.2');
CONTAINER_ADDRESSES.addAddress('169.254.170.23');
CONTAINER_ADDRESSES.addAddress('fd00:ec2::23', 'ipv6');

/** The token must not go to another machine in the clear. */
async function checkContainerUrl(text: string): Promise<void> {
  if (!URL.canParse(text)) throw new ArgoError('CONFIG_INVALID', 'invalid URL of the container credentials');
  const { protocol, hostname } = new URL(text);
  if (protocol === 'https:') return;
  if (protocol !== 'http:')
    throw new ArgoError('CONFIG_INVALID', `the container credentials cannot be at a ${protocol} URL`);
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : await lookup(host, { all: true }).then(
        (found) => found.map(({ address }) => address),
        (error: unknown) => {
          throw new ArgoError('UNAVAILABLE', `failed to resolve host ${quote(host)}, ${errorMessage(error)}`);
        },
      );
  const isAllowed = (address: string): boolean =>
    CONTAINER_ADDRESSES.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  if (!addresses.every(isAllowed)) {
    throw new ArgoError(
      'CONFIG_INVALID',
      `invalid endpoint host, ${quote(host)}, only loopback/ecs/eks hosts are allowed`,
    );
  }
}

/** The keys of the role of the EC2 instance. */
export function instanceCredentials(surroundings: AwsSurroundings): Promise<AwsCredentials> {
  return inStep('no EC2 IMDS role found', askInstance(surroundings));
}

async function askInstance({ env, profile, send, signal }: AwsSurroundings): Promise<AwsCredentials> {
  const setting = (name: string): string =>
    env[`AWS_${name.toUpperCase()}`] || profile.settings.get(name) || '';
  if (env['AWS_EC2_METADATA_DISABLED']?.toLowerCase() === 'true') {
    throw new ArgoError(
      'UNAUTHENTICATED',
      'operation error ec2imds: GetMetadata, access disabled to EC2 IMDS via client option, or "AWS_EC2_METADATA_DISABLED" environment variable',
    );
  }
  const isIpv6 = setting('ec2_metadata_service_endpoint_mode').toLowerCase() === 'ipv6';
  const endpoint =
    setting('ec2_metadata_service_endpoint') ||
    (isIpv6 ? 'http://[fd00:ec2::254]' : 'http://169.254.169.254');
  const ask = (path: string, request: Partial<HttpRequest>): Promise<CloudAnswer> =>
    send({
      timeoutMs: METADATA_TIMEOUT_MS,
      ...request,
      ...DIRECT,
      url: `${endpoint.replace(/\/+$/, '')}/latest${path}`,
      signal,
    });

  const needsToken = setting('ec2_metadata_v1_disabled').toLowerCase() === 'true';
  const lifetime = { 'x-aws-ec2-metadata-token-ttl-seconds': '300' };
  const login = await ask('/api/token', { method: 'PUT', headers: lifetime, timeoutMs: 1000 }).catch(
    (error: unknown) => {
      // Too far away for a token, as in a container, but maybe not for the rest.
      if (isArgoError(error, 'TIMEOUT') && !needsToken) return undefined;
      throw error;
    },
  );
  const hasNoTokens = login === undefined || ([403, 404, 405].includes(login.status) && !needsToken);
  if (!hasNoTokens && login.status !== 200) throw refusal(login);
  const headers: Record<string, string> = hasNoTokens ? {} : { 'x-aws-ec2-metadata-token': login.text };
  const roles = '/meta-data/iam/security-credentials/';
  const { status, text } = await ask(roles, { headers });
  const role = text.split('\n')[0]?.trim() ?? '';
  if (status !== 200 || role === '') throw new ArgoError('UNAUTHENTICATED', 'the instance has no role');
  return readKeys(await ask(roles + encodeURIComponent(role), { headers }));
}

const refusal = ({ statusText }: CloudAnswer): ArgoError =>
  new ArgoError('UNAUTHENTICATED', `the metadata service answered ${statusText}`);

/** Reads keys from the JSON of a metadata service. */
function readKeys(answer: CloudAnswer): AwsCredentials {
  if (answer.status !== 200) throw refusal(answer);
  const keys = readAnswer(answer.text, 'the metadata service');
  return completeKeys({
    accessKeyId: getString(keys, 'AccessKeyId'),
    secretAccessKey: getString(keys, 'SecretAccessKey'),
    sessionToken: getString(keys, 'Token'),
    expiresAt: readTime(getString(keys, 'Expiration')),
  });
}

const PROCESS_TIMEOUT_MS = 60_000;
const MAX_PROCESS_OUTPUT = 1024 * 1024;

const processError = (problem: string): ArgoError =>
  new ArgoError('UNAUTHENTICATED', `process provider error: ${problem}`);

/** Runs the program of `credential_process`, which prints the keys. */
export async function processCredentials(
  command: string,
  { env, signal }: AwsSurroundings,
): Promise<AwsCredentials> {
  const keys = readAnswer(await runCredentialProcess(command, env, signal), 'credential_process');
  if (getNumber(keys, 'Version') !== 1) throw processError('wrong version in process output (not 1)');
  const [accessKeyId, secretAccessKey] = ['AccessKeyId', 'SecretAccessKey'].map((name) => {
    const value = getString(keys, name);
    if (value === '') throw processError(`missing ${name} in process output`);
    return value;
  });
  return completeKeys({
    accessKeyId: accessKeyId ?? '',
    secretAccessKey: secretAccessKey ?? '',
    sessionToken: getString(keys, 'SessionToken'),
    expiresAt: readTime(getString(keys, 'Expiration')),
  });
}

async function runCredentialProcess(
  command: string,
  env: Environment,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (needsShell(command))
    throw processError('variables, pipes and other features of a shell are not supported');
  const [program = '', ...args] = splitWords(command);
  if (program === '') throw processError('failed to prepare command: command must not be empty');
  const running = promisify(execFile)(program, args, {
    env: { ...env },
    timeout: PROCESS_TIMEOUT_MS,
    maxBuffer: MAX_PROCESS_OUTPUT,
    killSignal: 'SIGKILL',
    signal,
  });
  // A program that asks for something must not wait for an answer.
  running.child.stdin?.end();
  try {
    return (await running).stdout;
  } catch (error) {
    if (signal?.aborted) throw new ArgoError('ABORTED', 'the operation was aborted');
    // The message of Node.js has the arguments and what the program wrote: both can be secret.
    const { code, killed } = error as { code?: unknown; killed?: boolean };
    if (code === 'ENOENT') throw processError('the program of credential_process was not found');
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw processError('the program wrote too much');
    if (killed) throw processError('credential process timed out');
    throw processError(
      `error in credential_process: exit status ${typeof code === 'number' ? code : 'unknown'}`,
    );
  }
}

/** True for a command that only works with a shell. The SDK of AWS has one, but then every setting is a script. */
function needsShell(command: string): boolean {
  const unquoted = command.replace(/\\.|'[^']*'|"((?:[^"\\]|\\.)*)"/gs, (_, inner: string | undefined) =>
    /[$`]/.test((inner ?? '').replace(/\\./gs, '')) ? '$' : '',
  );
  return /[$`|&;<>()*?[\n]|(?:^|\s)~|^\s*\w+=/.test(unquoted);
}
