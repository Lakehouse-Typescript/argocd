/** Replaces the token with which Argo CD logs in to a cluster. */
import { retry } from '../async.ts';
import { parseUnverified, stringClaim } from '../auth/index.ts';
import { hasReason } from '../cluster/api-error.ts';
import type { KubeClient } from '../cluster/client.ts';
import { ArgoError } from '../errors.ts';
import { getObject, isObject } from '../json/index.ts';
import { annotationsOf, type KubernetesObject, nameOf } from '../kube/types.ts';
import { wrapCause } from '../settings/index.ts';
import { secretBytes } from '../settings/objects.ts';
import { SECRETS, SERVICE_ACCOUNTS } from './resource-types.ts';

/** The secret that holds a token, and the service account that the token is for. */
export interface TokenOwner {
  readonly namespace: string;
  readonly secretName: string;
  readonly serviceAccount: string;
}

/** Finds out from a token itself where it comes from. Throws INVALID_ARGUMENT when it is not a token. */
export function ownerOfToken(token: string): TokenOwner {
  try {
    const { claims } = parseUnverified(token);
    const claim = (name: string): string => stringClaim(claims, `kubernetes.io/serviceaccount/${name}`);
    return {
      namespace: claim('namespace'),
      secretName: claim('secret.name'),
      serviceAccount: claim('service-account.name'),
    };
  } catch (error) {
    const problem = 'failed to parse service account token';
    throw wrapCause(`${problem}: ${problem}`, error);
  }
}

/** Creates a secret like the one with the old token, and waits until Kubernetes has put a new token into it. */
export async function createTokenSecret(
  client: KubeClient,
  { namespace, secretName }: TokenOwner,
  signal: AbortSignal,
): Promise<{ name: string; token: string }> {
  const existing = await client.get(SECRETS, secretName, { namespace, signal });
  const generateName = `${secretName.split('-').slice(0, -1).join('-')}-`;
  const created = await client.create(
    SECRETS,
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { generateName, namespace, annotations: annotationsOf(existing) },
      type: 'kubernetes.io/service-account-token',
    },
    { signal },
  );
  const name = nameOf(created);
  const isEmpty = (): ArgoError => new ArgoError('TIMEOUT', 'context deadline exceeded');
  try {
    const filled = await retry(
      async () => {
        const secret = await client.get(SECRETS, name, { namespace, signal });
        if (Object.keys(getObject(secret, 'data') ?? {}).length === 0) throw isEmpty();
        return secret;
      },
      {
        attempts: 60,
        delayMs: 500,
        isRetryable: (error) => error instanceof ArgoError && error.code === 'TIMEOUT',
        signal,
      },
    );
    return { name, token: secretBytes(filled, 'token')?.toString() ?? '' };
  } catch (error) {
    throw wrapCause('timed out waiting for secret to generate new token', error);
  }
}

/** Lets the service account refer to the new secret, and deletes the old one together with its token. */
export async function removeOldToken(
  client: KubeClient,
  { namespace, secretName, serviceAccount }: TokenOwner,
  newSecret: string,
  signal: AbortSignal,
): Promise<void> {
  const account = await client.get(SERVICE_ACCOUNTS, serviceAccount, { namespace, signal });
  await client.update(SERVICE_ACCOUNTS, withSecret(account, secretName, newSecret), { signal });
  try {
    await client.delete(SECRETS, secretName, { namespace, signal });
  } catch (error) {
    if (!hasReason(error, 'NotFound')) throw error;
  }
}

function withSecret(account: KubernetesObject, oldName: string, newName: string): KubernetesObject {
  const known = Array.isArray(account['secrets']) ? account['secrets'] : [];
  const others = known.filter((secret) => isObject(secret) && secret['name'] !== oldName);
  // The original changes nothing when the new secret is already there.
  if (others.some(({ name }) => name === newName)) return account;
  return { ...account, secrets: [...others, { name: newName }] };
}
