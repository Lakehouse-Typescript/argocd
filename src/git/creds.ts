/** The kinds of credentials for Git repositories, and how each is given to `git` and to our own HTTP requests. */
import type { Repository } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { hostname } from '../gotemplate/url.ts';
import { getString } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { CredentialStore } from './askpass.ts';
import { certificateBundleFor, certificatesFor, type TrustPaths, trustPathsFromEnv } from './certs.ts';
import { basicAuth, type TlsSettings } from './http.ts';
import type { ProxySettings } from './proxy.ts';
import { SecretDirectory, shellQuote } from './temp.ts';
import {
  type AzureServicePrincipal,
  type GitHubApp,
  readGoogleCredentials,
  TokenSource,
  type TokenTransport,
} from './tokens.ts';
import {
  credentialsOf,
  HTTP_PROXY_SCHEMES,
  portOf,
  SSH_PROXY_SCHEMES,
  tryParseUrl,
  validateProxyUrl,
} from './url.ts';

/** User name for access tokens that need none. */
const TOKEN_USERNAME = 'x-access-token';
/** The variables that hold an HTTP header for `git --config-env`. */
export const AUTH_HEADER_VARIABLES = ['ARGOCD_GIT_AUTH_HEADER', 'ARGOCD_GIT_BEARER_AUTH_HEADER'] as const;
/** What Azure DevOps shows as the author for tokens. */
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';

/** Variables for a `git` command. Must be closed when the command has ended. */
export interface CredentialEnvironment {
  variables: Record<string, string>;
  /** Deletes the files and credentials the variables refer to. */
  close(): Promise<void>;
}

/** Credentials of one repository. */
export interface GitCredentials {
  /** The variables that make `git` (also below `helm` and `kustomize`) use the credentials. */
  environment(signal?: AbortSignal): Promise<CredentialEnvironment>;
  /** Value of the `Authorization` header for HTTP requests; `undefined` when there is none. */
  authorization(signal?: AbortSignal): Promise<string | undefined>;
  /** Name and email address for commits; both are empty when they are not known. */
  userInfo(signal?: AbortSignal): Promise<{ name: string; email: string }>;
  /** Client certificate for HTTPS. */
  readonly clientCertificate?: { cert: string; key: string };
}

/** What the credentials need from the process that uses them. */
export interface CredentialContext {
  /** Passes passwords to `git`. */
  store: CredentialStore;
  /** Fetches and caches access tokens. */
  tokens: TokenSource;
  /** Where custom certificates and SSH known hosts are. */
  trust: TrustPaths;
  logger?: Logger;
}

/** Fills in the default token source and trust settings. */
export const credentialContext = (
  context: Pick<CredentialContext, 'store'> & Partial<CredentialContext>,
): CredentialContext => ({
  ...context,
  tokens: context.tokens ?? new TokenSource(context.logger ? { logger: context.logger } : {}),
  trust: context.trust ?? trustPathsFromEnv(),
});

const NO_USER = { name: '', email: '' };

/** No credentials: a public repository. */
export const noCredentials: GitCredentials = {
  environment: async () => ({ variables: {}, close: async () => {} }),
  authorization: async () => undefined,
  userInfo: async () => NO_USER,
};

/** True when a repository ignores certificate and host key errors. */
export const isInsecure = (repo: Repository): boolean =>
  !!(repo.insecureIgnoreHostKey || repo.insecure || repo.insecureOCIForceHttp);

/** Proxy of a repository. */
export const proxyOf = (repo: Repository): ProxySettings => ({ proxy: repo.proxy, noProxy: repo.noProxy });

/** The credentials of a repository, chosen in the order of the original. */
export function gitCredentials(repo: Repository, context: CredentialContext): GitCredentials {
  if (repo.password || repo.bearerToken) return httpsCredentials(repo, context);
  if (repo.sshPrivateKey) return sshCredentials(repo, repo.sshPrivateKey, context);
  if (repo.githubAppPrivateKey && repo.githubAppID) {
    return gitHubAppCredentials(repo, repo.githubAppPrivateKey, repo.githubAppID, context);
  }
  if (repo.gcpServiceAccountKey) return googleCloudCredentials(repo.gcpServiceAccountKey, context);
  if (repo.useAzureWorkloadIdentity) {
    return azureCredentials((signal) => context.tokens.azureWorkloadIdentity(signal), context);
  }
  const { azureServicePrincipalClientId, azureServicePrincipalClientSecret, azureServicePrincipalTenantId } =
    repo;
  if (azureServicePrincipalClientId && azureServicePrincipalClientSecret && azureServicePrincipalTenantId) {
    const principal = async (): Promise<AzureServicePrincipal> => ({
      ...(await tokenTransport(repo, repo.azureActiveDirectoryEndpoint ?? '', false, context)),
      clientId: azureServicePrincipalClientId,
      clientSecret: azureServicePrincipalClientSecret,
      tenantId: azureServicePrincipalTenantId,
      endpoint: repo.azureActiveDirectoryEndpoint ?? '',
    });
    return azureCredentials(
      async (signal) => context.tokens.azureServicePrincipal(await principal(), signal),
      context,
    );
  }
  return noCredentials;
}

/** TLS settings for requests to a host: custom certificate authorities and the client certificate. */
export async function tlsSettingsFor(
  url: string,
  options: { insecure: boolean; clientCertificate?: { cert: string; key: string } | undefined },
  trust: TrustPaths,
): Promise<TlsSettings> {
  const parsed = tryParseUrl(url);
  const serverName = parsed ? hostname(parsed.host) : '';
  // Like in the original, broken certificate data means that only the built-in authorities are trusted.
  const ca = options.insecure ? undefined : await certificatesFor(serverName, trust).catch(() => undefined);
  return { insecure: options.insecure, ca, ...options.clientCertificate };
}

function clientCertificateOf(repo: Repository): { cert: string; key: string } | undefined {
  const { tlsClientCertData: cert, tlsClientCertKey: key } = repo;
  return cert && key ? { cert, key } : undefined;
}

/** Proxy and TLS settings of a repository for requests to a token endpoint. */
async function tokenTransport(
  repo: Repository,
  url: string,
  insecure: boolean,
  context: CredentialContext,
): Promise<TokenTransport> {
  const proxy = safeProxy(repo.proxy, HTTP_PROXY_SCHEMES, context.logger);
  const clientCertificate = clientCertificateOf(repo);
  return {
    tls: await tlsSettingsFor(url, { insecure, clientCertificate }, context.trust),
    ...(proxy ? { proxy: { proxy, noProxy: repo.noProxy } } : {}),
  };
}

/** An unsafe proxy URL is ignored with a warning, like in the original. */
function safeProxy(
  proxy: string | undefined,
  schemes: string[],
  logger: Logger = silentLogger,
): string | undefined {
  if (!proxy) return undefined;
  try {
    validateProxyUrl(proxy, schemes);
    return proxy;
  } catch (error) {
    logger.warn(`rejecting unsafe proxy URL: ${errorMessage(error)}`);
    return undefined;
  }
}

/** Collects the variables and files of HTTPS credentials. */
async function httpsEnvironment(
  options: { insecure?: boolean; clientCertificate?: { cert: string; key: string } | undefined },
  login: { username: string; password: string },
  context: CredentialContext,
  extra: Record<string, string> = {},
): Promise<CredentialEnvironment> {
  const variables: Record<string, string> = { ...extra };
  if (options.insecure) variables['GIT_SSL_NO_VERIFY'] = 'true';
  let files: SecretDirectory | undefined;
  if (options.clientCertificate) {
    files = await SecretDirectory.create();
    try {
      variables['GIT_SSL_CERT'] = await files.write('cert.pem', options.clientCertificate.cert);
      variables['GIT_SSL_KEY'] = await files.write('key.pem', options.clientCertificate.key);
    } catch (error) {
      await files.close();
      throw error;
    }
  }
  const id = context.store.add(login.username, login.password);
  Object.assign(variables, context.store.environment(id));
  return {
    variables,
    close: async () => {
      context.store.remove(id);
      await files?.close();
    },
  };
}

function httpsCredentials(repo: Repository, context: CredentialContext): GitCredentials {
  const { username = '', password = '', bearerToken = '' } = repo;
  const clientCertificate = clientCertificateOf(repo);
  const login = { username: username || TOKEN_USERNAME, password };
  const header: Record<string, string> = {};
  // Without the header, git first asks the server which kind of authentication it wants.
  if (password && repo.forceHttpBasicAuth) {
    header['ARGOCD_GIT_AUTH_HEADER'] = `Authorization: ${basicAuth(username, password)}`;
  } else if (bearerToken) {
    header['ARGOCD_GIT_BEARER_AUTH_HEADER'] = `Authorization: Bearer ${bearerToken}`;
  }
  return {
    ...(clientCertificate ? { clientCertificate } : {}),
    environment: () =>
      httpsEnvironment({ insecure: isInsecure(repo), clientCertificate }, login, context, header),
    authorization: async () => (bearerToken ? `Bearer ${bearerToken}` : basicAuth(login.username, password)),
    userInfo: async () => ({ name: username, email: '' }),
  };
}

function sshCredentials(repo: Repository, key: string, context: CredentialContext): GitCredentials {
  const proxy = safeProxy(repo.proxy, SSH_PROXY_SCHEMES, context.logger);
  return {
    authorization: async () => undefined,
    userInfo: async () => NO_USER,
    environment: async () => {
      const files = await SecretDirectory.create();
      try {
        const variables: Record<string, string> = {};
        const caFile = await certificateBundleFor(repo.repo, context.trust);
        if (caFile !== '') variables['GIT_SSL_CAINFO'] = caFile;
        const args = ['ssh', '-i', await files.write('key', `${key}\n`)];
        args.push(...hostKeyOptions(isInsecure(repo), context.trust));
        if (proxy) Object.assign(variables, await addSshProxy(args, proxy, files));
        variables['GIT_SSH_COMMAND'] = args.map(shellQuote).join(' ');
        return { variables, close: () => files.close() };
      } catch (error) {
        await files.close();
        throw error;
      }
    },
  };
}

function hostKeyOptions(insecure: boolean, trust: TrustPaths): string[] {
  if (insecure) return ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null'];
  return ['-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${trust.knownHostsFile}`];
}

/** The command for SSH repositories without a key: `ssh` finds one itself, but the known hosts are still ours. */
export const sshCommandWithoutKey = (insecure: boolean, trust: TrustPaths): string =>
  ['ssh', ...hostKeyOptions(insecure, trust)].map(shellQuote).join(' ');

/**
 * Makes `ssh` connect through a SOCKS5 proxy. Host and port are written to a script instead of the command line,
 * which a shell reads twice; {@link validateProxyUrl} has made sure that they are harmless.
 */
async function addSshProxy(
  args: string[],
  proxy: string,
  files: SecretDirectory,
): Promise<Record<string, string>> {
  const url = validateProxyUrl(proxy, SSH_PROXY_SCHEMES);
  const script = `#!/bin/sh\nexec connect-proxy -5 -S ${hostname(url.host)}:${portOf(url)} "$@"\n`;
  const file = await files.write('proxy-command', script);
  args.push('-o', `ProxyCommand=/bin/sh ${shellQuote(file)} %h %p`);
  const login = credentialsOf(url);
  return {
    ...(login ? { SOCKS5_USER: login.username } : {}),
    ...(login?.password === undefined ? {} : { SOCKS5_PASSWD: login.password }),
  };
}

function gitHubAppCredentials(
  repo: Repository,
  privateKey: string,
  appId: number,
  context: CredentialContext,
): GitCredentials {
  const baseUrl = repo.githubAppEnterpriseBaseUrl ?? '';
  const clientCertificate = clientCertificateOf(repo);
  const insecure = isInsecure(repo);
  const app = async (): Promise<GitHubApp> => ({
    ...(await tokenTransport(repo, baseUrl || 'https://api.github.com', insecure, context)),
    appId,
    installationId: repo.githubAppInstallationID ?? 0,
    privateKey,
    baseUrl,
    repoUrl: repo.repo,
  });
  const token = async (signal?: AbortSignal): Promise<string> =>
    context.tokens.gitHubApp(await app(), signal);
  return {
    ...(clientCertificate ? { clientCertificate } : {}),
    environment: async (signal) => {
      const login = { username: TOKEN_USERNAME, password: await token(signal) };
      return httpsEnvironment({ insecure, clientCertificate }, login, context);
    },
    authorization: async (signal) => basicAuth(TOKEN_USERNAME, await token(signal)),
    userInfo: async (signal) => context.tokens.gitHubAppUser(await app(), signal),
  };
}

function googleCloudCredentials(credentials: string, context: CredentialContext): GitCredentials {
  const username = (): string => {
    try {
      return getString(readGoogleCredentials(credentials), 'client_email') ?? '';
    } catch (error) {
      throw new ArgoError('INVALID_ARGUMENT', `failed to get username from creds: ${errorMessage(error)}`);
    }
  };
  const login = async (signal?: AbortSignal): Promise<{ username: string; password: string }> => {
    const name = username();
    const password = await fetchedToken(context.tokens.googleCloud(credentials, signal));
    return { username: name, password };
  };
  return {
    environment: async (signal) => httpsEnvironment({}, await login(signal), context),
    authorization: async (signal) => {
      const { username: name, password } = await login(signal);
      return basicAuth(name, password);
    },
    userInfo: async () => ({ name: username(), email: '' }),
  };
}

function azureCredentials(
  token: (signal?: AbortSignal) => Promise<string>,
  context: CredentialContext,
): GitCredentials {
  return {
    environment: async (signal) => {
      const password = await token(signal);
      const header = { ARGOCD_GIT_BEARER_AUTH_HEADER: `Authorization: Bearer ${password}` };
      return httpsEnvironment({}, { username: '', password }, context, header);
    },
    authorization: async (signal) => `Bearer ${await fetchedToken(token(signal))}`,
    userInfo: async () => ({ name: EMPTY_GUID, email: '' }),
  };
}

async function fetchedToken(token: Promise<string>): Promise<string> {
  try {
    return await token;
  } catch (error) {
    const code = error instanceof ArgoError ? error.code : 'INTERNAL';
    throw new ArgoError(code, `failed to get access token from creds: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}
