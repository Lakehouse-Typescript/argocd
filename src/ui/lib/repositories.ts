/** What a person enters about a repository or about credentials for many of them. */
import type { RepoCreds, Repository } from '../../api/types.ts';
import { isEmpty } from './documents.ts';

/** How Argo CD proves itself to a repository. */
export const AUTH_METHODS = [
  { value: 'none', label: 'Nothing, it is public' },
  { value: 'password', label: 'User name and password' },
  { value: 'token', label: 'Bearer token' },
  { value: 'ssh', label: 'SSH private key' },
  { value: 'github', label: 'GitHub App' },
  { value: 'google', label: 'Google Cloud service account' },
  { value: 'azure', label: 'Azure service principal' },
  { value: 'azure-workload', label: 'Azure workload identity' },
] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number]['value'];

/** All settings of both kinds of objects. Credentials have no name, no project and no settings for transfers. */
export type RepositoryDraft = Omit<Repository, 'repo'> & { readonly url: string };

const SECRETS: Readonly<Record<AuthMethod, readonly (keyof RepoCreds)[]>> = {
  none: [],
  password: ['username', 'password', 'forceHttpBasicAuth'],
  token: ['bearerToken'],
  ssh: ['sshPrivateKey'],
  github: ['githubAppID', 'githubAppInstallationID', 'githubAppPrivateKey', 'githubAppEnterpriseBaseUrl'],
  google: ['gcpServiceAccountKey'],
  azure: [
    'azureServicePrincipalClientId',
    'azureServicePrincipalClientSecret',
    'azureServicePrincipalTenantId',
    'azureActiveDirectoryEndpoint',
  ],
  'azure-workload': ['useAzureWorkloadIdentity'],
};
const REPOSITORY_ONLY = ['name', 'project', 'insecure', 'enableLfs', 'depth'] as const;

/** Addresses such as `git@git.example.com:team/app.git` and `ssh://…`. */
export const isSsh = (url: string): boolean => /^(ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(url);

/** The methods that make sense for a type and an address. */
export function methodsFor(type: string | undefined, url: string): AuthMethod[] {
  if (type !== 'helm' && type !== 'oci' && isSsh(url)) return ['none', 'ssh'];
  if (type === 'oci') return ['none', 'password'];
  if (type === 'helm') return ['none', 'password', 'azure-workload'];
  return ['none', 'password', 'token', 'github', 'google', 'azure', 'azure-workload'];
}

/** What the server tells about the method that is used. It never tells secrets. */
export function methodOf(repository: Partial<Repository>): AuthMethod {
  if (repository.username) return 'password';
  if (repository.githubAppID) return 'github';
  if (repository.useAzureWorkloadIdentity) return 'azure-workload';
  return repository.azureServicePrincipalClientId ? 'azure' : 'none';
}

/** What is missing. */
export function repositoryProblem(draft: RepositoryDraft, method: AuthMethod): string | undefined {
  if (draft.url.trim() === '') return 'Enter the address';
  if (draft.type === 'helm' && draft.name === '') return 'A Helm repository needs a name';
  if (method === 'password' && !draft.password) return 'Enter the password';
  if (method === 'token' && !draft.bearerToken) return 'Enter the token';
  if (method === 'ssh' && !draft.sshPrivateKey) return 'Enter the private key';
  if (method === 'google' && !draft.gcpServiceAccountKey) return 'Enter the key of the service account';
  if (
    method === 'github' &&
    !(draft.githubAppID && draft.githubAppInstallationID && draft.githubAppPrivateKey)
  )
    return 'Enter the ID of the app, the ID of the installation and the private key';
  if (
    method === 'azure' &&
    !(
      draft.azureServicePrincipalClientId &&
      draft.azureServicePrincipalClientSecret &&
      draft.azureServicePrincipalTenantId
    )
  )
    return 'Enter the client ID, the client secret and the tenant ID';
  return Boolean(draft.tlsClientCertData) === Boolean(draft.tlsClientCertKey)
    ? undefined
    : 'A client certificate needs its key, and a key its certificate';
}

/** Leaves out the secrets of the other methods, and what does not fit to the kind of object. */
function settingsOf(
  draft: RepositoryDraft,
  method: AuthMethod,
  isTemplate: boolean,
): Record<string, unknown> {
  const unwanted = new Set<string>(
    Object.values(SECRETS)
      .flat()
      .filter((key) => !SECRETS[method].includes(key)),
  );
  for (const key of ['url', 'connectionState', 'inheritedCreds']) unwanted.add(key);
  if (isTemplate) for (const key of REPOSITORY_ONLY) unwanted.add(key);
  return Object.fromEntries(
    Object.entries(draft).filter(([key, value]) => !unwanted.has(key) && !isEmpty(value)),
  );
}

/** Charts in OCI registries are addressed without a scheme. */
const addressOf = ({ url, enableOCI }: RepositoryDraft): string =>
  enableOCI ? url.trim().replace(/^(https?|oci):\/\//, '') : url.trim();

export const repositoryOf = (draft: RepositoryDraft, method: AuthMethod): Repository => ({
  ...settingsOf(draft, method, false),
  repo: addressOf(draft),
});

export const credentialsOf = (draft: RepositoryDraft, method: AuthMethod): RepoCreds => ({
  ...settingsOf(draft, method, true),
  url: addressOf(draft),
});
