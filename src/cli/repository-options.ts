/** The flags that describe a repository or credentials for repositories. */
import type { RepoCreds, Repository } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { isHttpsUrl, isSshUrl } from '../git/url.ts';
import type { Cli } from './cli.ts';
import { bool, type FlagValues, int64, text } from './parser/flags.ts';

/** The flags that describe a repository. */
export const repoFlags = {
  'azure-active-directory-endpoint': text({
    usage:
      'Active Directory endpoint when not using default Azure public cloud (e.g. https://login.microsoftonline.de)',
  }),
  'azure-service-principal-client-id': text({ usage: 'client id of the Azure Service Principal' }),
  'azure-service-principal-client-secret': text({ usage: 'client secret of the Azure Service Principal' }),
  'azure-service-principal-tenant-id': text({ usage: 'tenant id of the Azure Service Principal' }),
  'bearer-token': text({ usage: 'bearer token to the Git BitBucket Data Center repository' }),
  depth: int64({
    usage:
      'Specify a custom depth for git clone operations. Unless specified, a full clone is performed using the depth of 0',
  }),
  'enable-lfs': bool({ usage: 'enable git-lfs (Large File Support) on this repository' }),
  'enable-oci': bool({
    usage: 'enable helm-oci (Helm OCI-Based Repository) (only valid for helm type repositories)',
  }),
  'force-http-basic-auth': bool({
    usage: 'whether to force use of basic auth when connecting repository via HTTP',
  }),
  'gcp-service-account-key-path': text({ usage: 'service account key for the Google Cloud Platform' }),
  'github-app-enterprise-base-url': text({
    usage: 'base url to use when using GitHub Enterprise (e.g. https://ghe.example.com/api/v3',
  }),
  'github-app-id': int64({ usage: 'id of the GitHub Application' }),
  'github-app-installation-id': int64({
    usage: 'installation id of the GitHub Application (optional, will be auto-discovered if not provided)',
  }),
  'github-app-private-key-path': text({ usage: 'private key of the GitHub Application' }),
  'insecure-ignore-host-key': bool({
    usage:
      'disables SSH strict host key checking (deprecated, use --insecure-skip-server-verification instead)',
  }),
  'insecure-oci-force-http': bool({ usage: 'Use http when accessing an OCI repository' }),
  'insecure-skip-server-verification': bool({ usage: 'disables server certificate and host key checks' }),
  name: text({ usage: 'name of the repository, mandatory for repositories of type helm' }),
  'no-proxy': text({ usage: "don't access these targets via proxy" }),
  password: text({ usage: 'password to the repository' }),
  project: text({ usage: 'project of the repository' }),
  proxy: text({ usage: 'use proxy to access repository' }),
  'ssh-private-key-path': text({ usage: 'path to the private ssh key (e.g. ~/.ssh/id_rsa)' }),
  'tls-client-cert-key-path': text({ usage: "path to the TLS client cert's key (must be PEM format)" }),
  'tls-client-cert-path': text({ usage: 'path to the TLS client cert (must be PEM format)' }),
  type: text({ usage: 'type of the repository, "git", "oci" or "helm"', default: 'git' }),
  'use-azure-workload-identity': bool({ usage: 'whether to use azure workload identity for authentication' }),
  username: text({ usage: 'username to the repository' }),
  'webhook-manifest-cache-warm-disabled': bool({
    usage:
      'disable manifest cache warming during webhook processing for this repository (recommended for large monorepos with plain YAML manifests)',
  }),
};

type RepoValues = FlagValues<typeof repoFlags>;

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** A repository with what the flags say, except for what is in files. */
export const repositoryOf = (repo: string, flags: FlagValues<typeof repoFlags>): Repository => ({
  repo,
  type: flags.type,
  name: flags.name,
  project: flags.project,
  username: flags.username,
  password: flags.password,
  bearerToken: flags['bearer-token'],
  insecureIgnoreHostKey: flags['insecure-ignore-host-key'],
  insecure: flags['insecure-skip-server-verification'],
  enableLfs: flags['enable-lfs'],
  enableOCI: flags['enable-oci'],
  githubAppID: Number(flags['github-app-id']),
  githubAppInstallationID: Number(flags['github-app-installation-id']),
  githubAppEnterpriseBaseUrl: flags['github-app-enterprise-base-url'],
  proxy: flags.proxy,
  noProxy: flags['no-proxy'],
  forceHttpBasicAuth: flags['force-http-basic-auth'],
  useAzureWorkloadIdentity: flags['use-azure-workload-identity'],
  azureServicePrincipalTenantId: flags['azure-service-principal-tenant-id'],
  azureServicePrincipalClientId: flags['azure-service-principal-client-id'],
  azureServicePrincipalClientSecret: flags['azure-service-principal-client-secret'],
  azureActiveDirectoryEndpoint: flags['azure-active-directory-endpoint'],
  depth: Number(flags.depth),
  webhookManifestCacheWarmDisabled: flags['webhook-manifest-cache-warm-disabled'],
  insecureOCIForceHttp: flags['insecure-oci-force-http'],
});

/** Reads the private key for SSH. */
export async function sshKey(
  cli: Cli,
  url: string,
  path: string,
  refusal = '--ssh-private-key-path is only supported for SSH repositories.',
): Promise<Pick<RepoCreds, 'sshPrivateKey'>> {
  if (path === '') return {};
  if (!isSshUrl(url)) throw invalid(refusal);
  try {
    return { sshPrivateKey: await cli.readFile(path) };
  } catch (error) {
    return cli.fatal(errorMessage(error));
  }
}

/** Reads the certificate and the key of a client. */
export async function clientCertificate(
  cli: Cli,
  url: string,
  flags: Pick<RepoValues, 'tls-client-cert-path' | 'tls-client-cert-key-path'>,
): Promise<Pick<RepoCreds, 'tlsClientCertData' | 'tlsClientCertKey'>> {
  const { 'tls-client-cert-path': certificate, 'tls-client-cert-key-path': key } = flags;
  if ((certificate === '') !== (key === ''))
    throw invalid('--tls-client-cert-path and --tls-client-cert-key-path must be specified together');
  if (certificate === '') return {};
  return {
    tlsClientCertData: await httpsSecret(cli, url, 'tls-client-cert-path', certificate),
    tlsClientCertKey: await cli.readFile(key),
  };
}

/** Reads the keys of applications and accounts at GitHub and Google. */
export async function cloudKeys(
  cli: Cli,
  url: string,
  flags: Pick<RepoValues, 'github-app-private-key-path' | 'gcp-service-account-key-path'>,
): Promise<Pick<RepoCreds, 'githubAppPrivateKey' | 'gcpServiceAccountKey'>> {
  const read = (name: keyof typeof flags) => httpsSecret(cli, url, name, flags[name]);
  return {
    githubAppPrivateKey: await read('github-app-private-key-path'),
    gcpServiceAccountKey: await read('gcp-service-account-key-path'),
  };
}

async function httpsSecret(cli: Cli, url: string, flag: string, path: string): Promise<string> {
  if (path === '') return '';
  if (!isHttpsUrl(url)) throw invalid(`--${flag} is only supported for HTTPS repositories`);
  return cli.readFile(path);
}

/** Asks for the password when there is only a user name. */
export async function askPassword(cli: Cli, credentials: Repository | RepoCreds): Promise<void> {
  if (credentials.username && !credentials.password) credentials.password = await cli.prompt.password();
}

/** Refuses bearer tokens together with a password. */
export function checkTokenAlone({ bearerToken, password }: Repository | RepoCreds): void {
  if (bearerToken && password) throw invalid('only --bearer-token or --password is allowed, not both');
}

/** Refuses bearer tokens for Helm and OCI. */
export function checkTokenType({ bearerToken, type }: Repository | RepoCreds): void {
  if (bearerToken && type !== 'git') throw invalid('--bearer-token is only supported for Git repositories');
}

/** Refuses bearer tokens for other addresses than HTTPS. */
export function checkTokenUrl({ bearerToken }: Repository | RepoCreds, url: string): void {
  if (bearerToken && !isHttpsUrl(url))
    throw invalid('--bearer-token is only supported for HTTPS repositories');
}

/** Refuses plain HTTP for repositories that are not in an OCI registry. */
export function checkPlainHttp({ insecureOCIForceHttp, type, enableOCI }: Repository | RepoCreds): void {
  if (insecureOCIForceHttp && type !== 'oci' && !(type === 'helm' && enableOCI))
    throw invalid('--insecure-oci-force-http requires --type oci or --enable-oci');
}
