/** Temporary keys for a role from the AWS Security Token Service (STS). */
import { readUserFile } from '../cli/files.ts';
import { ArgoError, withContext } from '../errors.ts';
import { type AwsService, awsEndpoint, type EndpointSettings } from './aws-endpoint.ts';
import { postToAws, xmlText } from './aws-request.ts';
import type { AwsCredentials } from './aws-signature.ts';
import { type CloudSend, inStep } from './http.ts';

/** The Security Token Service. */
export const STS: AwsService = { name: 'sts', label: 'STS' };

/** What a login needs to know about its surroundings. */
export interface AwsSurroundings extends EndpointSettings {
  readonly send: CloudSend;
  readonly signal: AbortSignal | undefined;
}

/** Gets keys; called again when they have expired. */
export type AwsLogin = () => Promise<AwsCredentials>;

/** A role, and how it is assumed. */
export interface AwsRole {
  readonly arn: string;
  /** Made up when it is empty. */
  readonly sessionName?: string | undefined;
  readonly externalId?: string | undefined;
  readonly durationSeconds?: number;
}

/** Exchanges the keys from `login` for those of a role. */
export function assumeRole(
  role: AwsRole,
  login: AwsLogin,
  surroundings: AwsSurroundings,
): Promise<AwsCredentials> {
  const { arn, sessionName, externalId, durationSeconds = 900 } = role;
  const query = {
    RoleArn: arn,
    RoleSessionName: sessionName || newSessionName('aws-go-sdk-'),
    DurationSeconds: String(durationSeconds),
    ...(externalId && { ExternalId: externalId }),
  };
  return askTokenService('AssumeRole', query, login, surroundings);
}

/** Exchanges the token in a file, such as the one of a Kubernetes service account, for keys of a role. */
export async function assumeRoleWithToken(
  { arn, sessionName }: AwsRole,
  tokenFile: string,
  surroundings: AwsSurroundings,
): Promise<AwsCredentials> {
  const query = {
    RoleArn: arn,
    RoleSessionName: sessionName || newSessionName(''),
    WebIdentityToken: await inStep(
      'failed to retrieve jwt from provide source',
      withContext(`unable to read file at ${tokenFile}`, readUserFile(tokenFile)),
    ),
  };
  const answer = askTokenService('AssumeRoleWithWebIdentity', query, undefined, surroundings);
  return inStep('failed to retrieve credentials', answer);
}

const newSessionName = (prefix: string): string => `${prefix}${Date.now()}000000`;

async function askTokenService(
  operation: string,
  query: Readonly<Record<string, string>>,
  login: AwsLogin | undefined,
  surroundings: AwsSurroundings,
): Promise<AwsCredentials> {
  const ask = async (): Promise<AwsCredentials> => {
    const { text } = await postToAws({
      ...surroundings,
      service: STS,
      url: awsEndpoint(STS, surroundings),
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams({ Action: operation, ...query, Version: '2011-06-15' }).toString(),
      credentials: await login?.(),
    });
    return completeKeys({
      accessKeyId: xmlText(text, 'AccessKeyId'),
      secretAccessKey: xmlText(text, 'SecretAccessKey'),
      sessionToken: xmlText(text, 'SessionToken'),
      expiresAt: readTime(xmlText(text, 'Expiration')),
    });
  };
  return inStep(`operation error STS: ${operation}`, ask());
}

/** Refuses an answer that has no keys. */
export function completeKeys(credentials: AwsCredentials): AwsCredentials {
  if (credentials.accessKeyId !== '' && credentials.secretAccessKey !== '') return credentials;
  throw new ArgoError('UNAUTHENTICATED', 'no credentials in the answer');
}

/** The milliseconds since 1970 of a time in an answer; `undefined` when there is none. */
export const readTime = (text: string): number | undefined => Date.parse(text) || undefined;
