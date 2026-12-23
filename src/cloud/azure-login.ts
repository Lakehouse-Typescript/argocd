/** Logs in to an AKS cluster with Entra ID, with the environment variables of kubelogin and Argo CD. */
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { getString } from '../json/index.ts';
import {
  AZURE_PUBLIC_CLOUD,
  type AzureApp,
  type AzureProof,
  azureAppToken,
  managedIdentityToken,
  readTokenFile,
} from './azure.ts';
import { certificateAssertion } from './azure-certificate.ts';
import { clusterOfClaims, popToken } from './azure-pop.ts';
import { type CloudSend, readAnswer, sendCloudRequest } from './http.ts';
import type { AccessToken } from './oauth.ts';

/** The application id of the API servers of AKS. */
const AKS_SERVER_ID = '6dae42f8-4368-4678-94ff-3960e28e3630';

const CLOUDS = new Map([
  ['AZUREUSGOVERNMENT', 'https://login.microsoftonline.us/'],
  ['AZUREUSGOVERNMENTCLOUD', 'https://login.microsoftonline.us/'],
  ['AZURECHINACLOUD', 'https://login.chinacloudapi.cn/'],
]);

/** Options of {@link azureLogin}. */
export interface AzureLoginOptions {
  readonly env: Environment;
  readonly signal: AbortSignal | undefined;
  /** Sends the requests, for tests. */
  readonly send?: CloudSend;
}

const invalid = (problem: string): ArgoError => new ArgoError('CONFIG_INVALID', problem);

/** A token for the API server of an AKS cluster. */
export async function azureLogin(options: AzureLoginOptions): Promise<AccessToken> {
  const { env, signal, send } = options;
  const method = env['AAD_LOGIN_METHOD'] || 'workloadidentity';
  const server = (env['AAD_SERVER_APPLICATION_ID'] ?? AKS_SERVER_ID).replace(/\/+$/, '');
  const scope = server.endsWith('/.default') ? server : `${server}/.default`;
  const clientId = env['AZURE_CLIENT_ID'] ?? env['AAD_SERVICE_PRINCIPAL_CLIENT_ID'];
  switch (method) {
    case 'workloadidentity': {
      const app = readApp(env, clientId);
      const assertion = await workloadAssertion(options);
      return azureAppToken(app, { assertion }, scope, { signal, send });
    }
    case 'spn': {
      const claims = popClaims(env);
      const app = readApp(env, clientId);
      const cluster = claims === undefined ? undefined : clusterOfClaims(claims);
      const proof = await principalProof(env, app);
      const request = (form: Record<string, string>): Promise<AccessToken> =>
        azureAppToken(app, proof, scope, { signal, send, form });
      return cluster === undefined ? request({}) : popToken(cluster, request);
    }
    case 'msi':
      return managedIdentityToken(scope.replace(/\/\.default$/, ''), { env, clientId, signal, send });
    case 'devicecode':
    case 'interactive':
    case 'ropc':
    case 'azurecli':
    case 'azd':
    case 'azurepipelines':
      throw new ArgoError(
        'UNIMPLEMENTED',
        `the login method ${method} is not supported, only workloadidentity, spn and msi`,
      );
    default:
      throw invalid('unsupported token provider');
  }
}

function readApp(env: Environment, clientId = ''): AzureApp {
  if (clientId === '') throw invalid('client ID cannot be empty');
  const { AZURE_TENANT_ID: tenantId = '' } = env;
  if (tenantId === '') throw invalid('tenant ID cannot be empty');
  if (!/^[A-Za-z0-9.-]+$/.test(tenantId)) throw invalid('invalid tenantID');
  const cloud = CLOUDS.get(env['AAD_ENVIRONMENT_NAME']?.toUpperCase() ?? '');
  const endpoint = env['AZURE_AUTHORITY_HOST'] || cloud || AZURE_PUBLIC_CLOUD;
  if (!/^https:\/\//i.test(endpoint)) throw invalid('cannot use an authority host without https');
  return { tenantId, clientId, endpoint };
}

/** What proves the identity of a workload: the token of a GitHub workflow or of a Kubernetes service account. */
async function workloadAssertion({
  env,
  signal,
  send = sendCloudRequest,
}: AzureLoginOptions): Promise<string> {
  const { ACTIONS_ID_TOKEN_REQUEST_TOKEN: token, ACTIONS_ID_TOKEN_REQUEST_URL: url } = env;
  if (token && url) return gitHubToken(url, token, send, signal);
  const file = env['AZURE_FEDERATED_TOKEN_FILE'];
  if (!file) throw invalid('federated token file cannot be empty');
  return readTokenFile(file);
}

async function gitHubToken(
  requestUrl: string,
  requestToken: string,
  send: CloudSend,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (!URL.canParse(requestUrl)) throw invalid('unable to parse ACTIONS_ID_TOKEN_REQUEST_URL');
  const url = new URL(requestUrl);
  url.searchParams.set('audience', 'api://AzureADTokenExchange');
  const headers = { authorization: `bearer ${requestToken}`, accept: 'application/json; api-version=2.0' };
  const { status, text } = await send({ url: url.href, headers, signal });
  if (status !== 200) {
    throw new ArgoError(
      'UNAUTHENTICATED',
      `github actions ID token request failed with status code: ${status}`,
    );
  }
  const token = getString(readAnswer(text, 'GitHub Actions'), 'value');
  if (token === '') throw new ArgoError('UNAUTHENTICATED', 'github actions ID token is empty');
  return token;
}

/** The certificate of a service principal, or its secret. */
async function principalProof(env: Environment, app: AzureApp): Promise<AzureProof> {
  const certificate = env['AZURE_CLIENT_CERTIFICATE_PATH'] ?? env['AAD_SERVICE_PRINCIPAL_CLIENT_CERTIFICATE'];
  if (certificate) return { assertion: await certificateAssertion(app, certificate) };
  const secret = env['AZURE_CLIENT_SECRET'] ?? env['AAD_SERVICE_PRINCIPAL_CLIENT_SECRET'];
  if (secret) return { secret };
  throw invalid('client secret cannot be empty');
}

/** The claims for a proof-of-possession token; `undefined` when a usual token is wanted. */
function popClaims(env: Environment): string | undefined {
  // The values that Go accepts as true.
  if (!/^(?:1|t|T|true|TRUE|True)$/.test(env['AAD_IS_POP_TOKEN_ENABLED'] ?? '')) return undefined;
  const claims = env['AAD_POP_TOKEN_CLAIMS'];
  if (claims) return claims;
  throw invalid('env AAD_IS_POP_TOKEN_ENABLED is enabled but AAD_POP_TOKEN_CLAIMS is not set');
}
