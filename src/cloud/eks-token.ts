/** Tokens for the API server of an EKS cluster: a signed URL that tells the cluster who the caller is. */
import { sleep } from '../async.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { type AwsConfigOptions, loadAwsConfig } from './aws.ts';
import { STS } from './aws-roles.ts';
import { presignUrl } from './aws-signature.ts';
import { inStep } from './http.ts';
import type { AccessToken } from './oauth.ts';

const PREFIX = 'k8s-aws-v1.';
const CLUSTER_HEADER = 'x-k8s-aws-id';
/** EKS ignores this value, but wants it. */
const EXPIRES_SECONDS = 60;
/** The URL is valid for 15 minutes; a new token is wanted a little earlier. */
const LIFETIME_MS = 14 * 60_000;

/** Options of {@link eksToken}. */
export interface EksTokenOptions extends Omit<AwsConfigOptions, 'signal'> {
  readonly clusterName: string;
  /** A role to assume first. */
  readonly roleArn?: string | undefined;
  readonly signal: AbortSignal | undefined;
}

/** Makes a token. It may fail for a while when the pod has just started, so it is tried again until the time is up. */
export async function eksToken(
  options: EksTokenOptions,
  { timeoutMs = 60_000, intervalMs = 5000 } = {},
): Promise<AccessToken> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([timeout, ...(options.signal ? [options.signal] : [])]);
  for (;;) {
    try {
      const url = await signedIdentityRequest({ ...options, signal });
      const token = PREFIX + Buffer.from(url).toString('base64url');
      return { token, expiresAt: Date.now() + LIFETIME_MS };
    } catch (error) {
      await sleep(intervalMs, signal).catch(() => undefined);
      if (!signal.aborted) continue;
      throw new ArgoError(
        options.signal?.aborted ? 'ABORTED' : 'TIMEOUT',
        `timeout while trying to get signed aws request: last error: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
}

/** A URL that calls `GetCallerIdentity` in the name of the current identity. */
export async function signedIdentityRequest(options: EksTokenOptions): Promise<string> {
  const { clusterName, roleArn } = options;
  const own = await loadAwsConfig(options).catch((error: unknown) => {
    throw wrapError('error loading AWS configuration', error);
  });
  const config = roleArn ? own.withRole(roleArn) : own;
  const sign = async (): Promise<string> => {
    const credentials = await config.credentials();
    const url = config.endpoint(STS);
    url.search = 'Action=GetCallerIdentity&Version=2011-06-15';
    const scope = { region: config.region, service: STS.name, date: new Date() };
    return presignUrl(url, { [CLUSTER_HEADER]: clusterName }, EXPIRES_SECONDS, credentials, scope);
  };
  return inStep('error presigning AWS request: operation error STS: GetCallerIdentity', sign());
}
