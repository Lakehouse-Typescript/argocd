/** The AWS identity of the pod or the node. */
import { readFile } from 'node:fs/promises';
import type { AwsCredentials } from '../../applicationset/scm/aws.ts';
import { answerJson, requestText, type ScmAnswer } from '../../applicationset/scm/http.ts';
import { ArgoError, withContext } from '../../errors.ts';
import { getString } from '../../json/index.ts';

const METADATA_TIMEOUT_MS = 5000;
const INSTANCE_METADATA = 'http://169.254.169.254/latest';

/**
 * Finds credentials in the order of the AWS SDK: environment variables, the token of a Kubernetes service account,
 * the credentials of a container, the role of the EC2 instance. Files with profiles are not read.
 */
export async function awsCredentials(
  env: NodeJS.ProcessEnv,
  region: string,
  signal: AbortSignal,
): Promise<AwsCredentials> {
  const accessKeyId = env['AWS_ACCESS_KEY_ID'] || env['AWS_ACCESS_KEY'];
  const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'] || env['AWS_SECRET_KEY'];
  if (accessKeyId && secretAccessKey) {
    return { accessKeyId, secretAccessKey, sessionToken: env['AWS_SESSION_TOKEN'] };
  }
  const { AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile, AWS_ROLE_ARN: role } = env;
  if (tokenFile && role) return serviceAccountCredentials(tokenFile, role, env, region, signal);
  const path = env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
  const url = path ? `http://169.254.170.2${path}` : env['AWS_CONTAINER_CREDENTIALS_FULL_URI'];
  if (url) return containerCredentials(url, env, signal);
  return withContext('no EC2 IMDS role found', instanceCredentials(signal));
}

async function serviceAccountCredentials(
  tokenFile: string,
  role: string,
  env: NodeJS.ProcessEnv,
  region: string,
  signal: AbortSignal,
): Promise<AwsCredentials> {
  const query = new URLSearchParams({
    Action: 'AssumeRoleWithWebIdentity',
    RoleArn: role,
    RoleSessionName: env['AWS_ROLE_SESSION_NAME'] || `aws-go-sdk-${Date.now()}000000`,
    Version: '2011-06-15',
    WebIdentityToken: await readFile(tokenFile, 'utf8'),
  });
  const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const url = env['AWS_ENDPOINT_URL_STS'] || env['AWS_ENDPOINT_URL'] || `https://sts.${region}.${domain}/`;
  const headers = { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' };
  const answer = await requestText({ url, method: 'POST', headers, body: query.toString(), signal });
  const read = (name: string): string =>
    new RegExp(`<${name}>([^<]*)</${name}>`).exec(answer.text)?.[1] ?? '';
  if (answer.status !== 200) {
    throw new ArgoError(
      'UNAUTHENTICATED',
      `operation error STS: AssumeRoleWithWebIdentity, https response error StatusCode: ${answer.status}, api error ${read('Code')}: ${read('Message')}`,
    );
  }
  return complete(read('AccessKeyId'), read('SecretAccessKey'), read('SessionToken'));
}

async function containerCredentials(
  url: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<AwsCredentials> {
  const file = env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
  const token = file ? (await readFile(file, 'utf8')).trim() : env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
  return readKeys(await metadata(url, token ? { authorization: token } : {}, signal));
}

async function instanceCredentials(signal: AbortSignal): Promise<AwsCredentials> {
  const lifetime = { 'x-aws-ec2-metadata-token-ttl-seconds': '300' };
  const { text: token } = await metadata(`${INSTANCE_METADATA}/api/token`, lifetime, signal, 'PUT');
  const headers = { 'x-aws-ec2-metadata-token': token };
  const roles = `${INSTANCE_METADATA}/meta-data/iam/security-credentials/`;
  const { status, text } = await metadata(roles, headers, signal);
  const role = text.split('\n')[0]?.trim() ?? '';
  if (status !== 200 || role === '') throw new ArgoError('UNAUTHENTICATED', 'the instance has no role');
  return readKeys(await metadata(roles + encodeURIComponent(role), headers, signal));
}

const metadata = (
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  method = 'GET',
): Promise<ScmAnswer> =>
  requestText({ url, method, headers, timeoutMs: METADATA_TIMEOUT_MS, maxRedirects: 0, signal });

function readKeys(answer: ScmAnswer): AwsCredentials {
  if (answer.status !== 200) {
    throw new ArgoError('UNAUTHENTICATED', `the metadata service answered ${answer.statusText}`);
  }
  const keys = answerJson(answer);
  return complete(
    getString(keys, 'AccessKeyId'),
    getString(keys, 'SecretAccessKey'),
    getString(keys, 'Token'),
  );
}

function complete(accessKeyId: string, secretAccessKey: string, sessionToken: string): AwsCredentials {
  if (accessKeyId !== '' && secretAccessKey !== '') return { accessKeyId, secretAccessKey, sessionToken };
  throw new ArgoError('UNAUTHENTICATED', 'no credentials in the answer');
}
