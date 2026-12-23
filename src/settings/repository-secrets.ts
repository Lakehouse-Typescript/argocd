/** Repositories and credentials as Argo CD stores them: one secret for each. */
import type { RepoCreds, Repository } from '../api/types.ts';
import { type ArgoError, isArgoError } from '../errors.ts';
import { withoutEmpty } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { parseBool, parseInteger } from './go-decode.ts';
import { type Data, secretData, withSecretData } from './objects.ts';

/** What is stored about credentials as well as about repositories, under the same names as in the API. */
const COMMON_TEXTS = [
  'username',
  'password',
  'bearerToken',
  'sshPrivateKey',
  'tlsClientCertData',
  'tlsClientCertKey',
  'type',
  'githubAppPrivateKey',
  'githubAppEnterpriseBaseUrl',
  'gcpServiceAccountKey',
  'proxy',
  'noProxy',
  'azureServicePrincipalClientId',
  'azureServicePrincipalClientSecret',
  'azureServicePrincipalTenantId',
  'azureActiveDirectoryEndpoint',
] as const satisfies readonly (keyof Repository & keyof RepoCreds)[];
const REPOSITORY_TEXTS = [
  ...COMMON_TEXTS,
  'name',
  'project',
] as const satisfies readonly (keyof Repository)[];

const number = (value: string): number => parseInteger(value);

/** Flags and numbers, in the order in which the original reads them: it stops at the first broken one. */
const COMMON_PARSERS = {
  enableOCI: parseBool,
  insecureOCIForceHttp: parseBool,
  githubAppID: number,
  githubAppInstallationID: number,
  forceHttpBasicAuth: parseBool,
  useAzureWorkloadIdentity: parseBool,
};
const REPOSITORY_PARSERS = {
  insecureIgnoreHostKey: parseBool,
  insecure: parseBool,
  enableLfs: parseBool,
  ...COMMON_PARSERS,
  depth: number,
  webhookManifestCacheWarmDisabled: parseBool,
};

const namesOf = <T extends object>(object: T): (keyof T & string)[] =>
  Object.keys(object) as (keyof T & string)[];

/** Credentials have two fields that are written with other names than those of repositories. */
const OTHER_NAMES: Readonly<Record<string, string>> = {
  azureServicePrincipalClientId: 'azureServicePrincipalClientID',
  azureServicePrincipalTenantId: 'azureServicePrincipalTenantID',
};

/** Reads the secret of a repository. With an error, the repository has only what comes before the broken value. */
export function readRepository(secret: KubernetesObject): { repository: Repository; error?: ArgoError } {
  const data = secretData(secret);
  const repository: Repository = {
    repo: data.get('url') ?? '',
    ...withoutEmpty(pick(REPOSITORY_TEXTS, (name) => data.get(name))),
  };
  const error = readOthers(repository, data, REPOSITORY_PARSERS);
  return { repository, ...(error && { error }) };
}

/** Reads the secret of a repository. Throws CONFIG_INVALID when a flag or a number cannot be read. */
export function repositoryFromSecret(secret: KubernetesObject): Repository {
  const { repository, error } = readRepository(secret);
  if (error) throw error;
  return repository;
}

/** Reads the secret of credentials. Throws CONFIG_INVALID when a flag or a number cannot be read. */
export function credentialsFromSecret(secret: KubernetesObject): RepoCreds {
  const data = secretData(secret);
  const credentials: RepoCreds = {
    url: data.get('url') ?? '',
    ...withoutEmpty(pick(COMMON_TEXTS, (name) => data.get(OTHER_NAMES[name] ?? '') || data.get(name))),
  };
  const error = readOthers(credentials, data, COMMON_PARSERS);
  if (error) throw error;
  return credentials;
}

/** Sets flags and numbers. Returns the error for the first one that cannot be read. */
function readOthers<T extends object>(
  target: T,
  data: Data,
  parsers: { [K in keyof T]?: (value: string) => T[K] },
): ArgoError | undefined {
  for (const name of namesOf(parsers)) {
    const value = data.get(name);
    if (value === undefined) continue;
    try {
      const parsed = parsers[name]?.(value);
      if (parsed) target[name] = parsed;
    } catch (error) {
      if (isArgoError(error)) return error;
      throw error;
    }
  }
  return undefined;
}

function pick<K extends string, T>(names: readonly K[], read: (name: K) => T | undefined): { [P in K]?: T } {
  const result: { [P in K]?: T } = {};
  for (const name of names) {
    const value = read(name);
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Writes a repository into its secret. Values that were never there stay out when they are empty. */
export function repositoryToSecret(repository: Repository, secret: KubernetesObject): KubernetesObject {
  const names = [...REPOSITORY_TEXTS, ...namesOf(REPOSITORY_PARSERS)];
  const fields = names.map((name) => [name, repository[name] ?? ''] as const);
  return withFields(secret, [['url', repository.repo], ...fields]);
}

/** Writes credentials into their secret. Values that were never there stay out when they are empty. */
export function credentialsToSecret(credentials: RepoCreds, secret: KubernetesObject): KubernetesObject {
  const names = [...COMMON_TEXTS, ...namesOf(COMMON_PARSERS)];
  const fields = names.map((name) => [OTHER_NAMES[name] ?? name, credentials[name] ?? ''] as const);
  return withFields(secret, [['url', credentials.url], ...fields]);
}

function withFields(
  secret: KubernetesObject,
  fields: readonly (readonly [key: string, value: string | number | boolean])[],
): KubernetesObject {
  const current = secretData(secret);
  const parsers: ReadonlyMap<string, unknown> = new Map(Object.entries(REPOSITORY_PARSERS));
  const changes = new Map<string, string>();
  for (const [key, value] of fields) {
    const parser = parsers.get(key);
    const emptyValue = parser === parseBool ? 'false' : parser === undefined ? '' : '0';
    if (value || current.has(key)) changes.set(key, value ? String(value) : emptyValue);
  }
  return withSecretData(secret, changes);
}

/** True when a repository has its own credentials, so that no credential template applies. */
export const hasCredentials = (repository: Repository): boolean =>
  Boolean(
    repository.username ||
      repository.password ||
      repository.bearerToken ||
      repository.sshPrivateKey ||
      repository.tlsClientCertData ||
      repository.githubAppPrivateKey ||
      repository.useAzureWorkloadIdentity ||
      repository.azureServicePrincipalClientSecret,
  );

const FLAGS = [
  'enableOCI',
  'insecureOCIForceHttp',
  'forceHttpBasicAuth',
  'useAzureWorkloadIdentity',
] as const;

/** The repository with the credentials of a template. What the repository has itself stays, except for flags. */
export const withCredentials = (repository: Repository, credentials: RepoCreds): Repository =>
  merged(repository, credentials, COMMON_TEXTS, FLAGS);

/**
 * The repository with the credentials of another one. What the repository has itself stays, except for flags. Proxy and
 * type are not credentials.
 */
export const withCredentialsOf = (repository: Repository, other: Repository): Repository =>
  merged(
    repository,
    other,
    COMMON_TEXTS.filter((name) => !['proxy', 'noProxy', 'type'].includes(name)),
    FLAGS.filter((name) => name !== 'enableOCI'),
  );

function merged(
  repository: Repository,
  source: Repository | RepoCreds,
  texts: readonly (typeof COMMON_TEXTS)[number][],
  flags: readonly (typeof FLAGS)[number][],
): Repository {
  const { ...result } = repository;
  for (const name of flags) delete result[name];
  return {
    ...result,
    ...withoutEmpty(pick(flags, (name) => source[name])),
    ...withoutEmpty(pick(texts, (name) => repository[name] || source[name])),
    ...withoutEmpty(
      pick(['githubAppID', 'githubAppInstallationID'], (name) => repository[name] || source[name]),
    ),
  };
}
