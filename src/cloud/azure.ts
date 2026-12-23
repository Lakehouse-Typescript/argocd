/** Tokens of Azure (Entra ID) for applications and for managed identities. */
import { retry } from '../async.ts';
import { readUserFile } from '../cli/files.ts';
import type { Environment } from '../env.ts';
import { ArgoError, isArgoError, withContext } from '../errors.ts';
import { type CloudSend, DIRECT, sendCloudRequest } from './http.ts';
import { type AccessToken, readToken, requestOAuthToken, type TokenRequestOptions } from './oauth.ts';

/** Where the public cloud issues tokens. */
export const AZURE_PUBLIC_CLOUD = 'https://login.microsoftonline.com';

/** An application, and where it logs in. */
export interface AzureApp {
  readonly tenantId: string;
  readonly clientId: string;
  /** The login URL of the cloud. */
  readonly endpoint: string;
}

/** The secret of an application, or a signed token that proves its identity. */
export type AzureProof = { readonly secret: string } | { readonly assertion: string };

/** Options of {@link azureAppToken}. */
export interface AzureTokenOptions extends TokenRequestOptions {
  /** More fields for the request. */
  readonly form?: Readonly<Record<string, string>>;
}

/** The address of the token endpoint of a tenant. */
export const azureTokenUrl = ({ endpoint, tenantId }: Omit<AzureApp, 'clientId'>): string =>
  `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

/** A token for an application. */
export function azureAppToken(
  app: AzureApp,
  proof: AzureProof,
  scope: string,
  { form = {}, ...options }: AzureTokenOptions,
): Promise<AccessToken> {
  const proofFields: Record<string, string> =
    'secret' in proof
      ? { client_secret: proof.secret }
      : {
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: proof.assertion,
        };
  const fields = {
    grant_type: 'client_credentials',
    client_id: app.clientId,
    ...proofFields,
    scope,
    ...form,
  };
  return requestOAuthToken(azureTokenUrl(app), fields, options);
}

/** Exchanges the service account token of the pod for an Azure token, as set up by the Azure workload identity webhook. */
export async function azureWorkloadIdentityToken(
  env: Environment,
  scope: string,
  signal?: AbortSignal,
): Promise<AccessToken> {
  const {
    AZURE_TENANT_ID: tenantId,
    AZURE_CLIENT_ID: clientId,
    AZURE_FEDERATED_TOKEN_FILE: tokenFile,
    AZURE_AUTHORITY_HOST: endpoint,
  } = env;
  if (!tenantId || !clientId || !tokenFile) {
    throw new ArgoError(
      'CONFIG_INVALID',
      'workload identity is not configured: AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_FEDERATED_TOKEN_FILE must be set',
    );
  }
  const app = { tenantId, clientId, endpoint: endpoint || AZURE_PUBLIC_CLOUD };
  const proof = { assertion: await readTokenFile(tokenFile) };
  return azureAppToken(app, proof, scope, { timeoutMs: 15_000, signal });
}

/** Reads the token that Kubernetes renews in a file. */
export const readTokenFile = async (path: string): Promise<string> =>
  (await withContext('failed to read the federated token', readUserFile(path))).trim();

const METADATA_URL = 'http://169.254.169.254/metadata/identity/oauth2/token';
const METADATA_TIMEOUT_MS = 10_000;

/** Options of {@link managedIdentityToken}. */
export interface ManagedIdentityOptions {
  readonly env: Environment;
  /** The identity, if the machine has more than one. */
  readonly clientId?: string | undefined;
  readonly signal: AbortSignal | undefined;
  /** Sends the requests, for tests. */
  readonly send?: CloudSend | undefined;
}

/** A token for the managed identity of the virtual machine. */
export function managedIdentityToken(
  resource: string,
  { env, clientId, signal, send = sendCloudRequest }: ManagedIdentityOptions,
): Promise<AccessToken> {
  const query = new URLSearchParams({
    'api-version': '2018-02-01',
    ...(clientId && { client_id: clientId }),
    resource,
  });
  const attempt = async (): Promise<AccessToken> => {
    if (env['IDENTITY_ENDPOINT'] || env['MSI_ENDPOINT']) {
      throw new ArgoError(
        'UNIMPLEMENTED',
        'managed identities of App Service, Azure Arc, Azure ML, Cloud Shell and Service Fabric are not supported',
      );
    }
    const answer = await send({
      ...DIRECT,
      url: `${METADATA_URL}?${query}`,
      headers: { metadata: 'true' },
      timeoutMs: METADATA_TIMEOUT_MS,
      signal,
    });
    if (answer.status === 200) return readToken(answer.text);
    // Azure asks its users to try again after these.
    const isTemporary = [404, 410, 429].includes(answer.status) || answer.status >= 500;
    throw new ArgoError(
      isTemporary ? 'UNAVAILABLE' : 'UNAUTHENTICATED',
      `the metadata service answered ${answer.statusText}: ${answer.text.slice(0, 1024)}`,
    );
  };
  const isRetryable = (error: unknown): boolean => isArgoError(error, 'UNAVAILABLE');
  return withContext(
    'ManagedIdentityCredential',
    retry(attempt, { attempts: 3, delayMs: 1000, factor: 2, isRetryable, signal }),
  );
}
