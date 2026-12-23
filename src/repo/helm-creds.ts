/** Credentials for Helm repositories and OCI registries. */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Repository } from '../api/types.ts';
import { certificateBundleFor } from '../git/certs.ts';
import { type CredentialContext, tlsSettingsFor } from '../git/creds.ts';
import type { Environment } from '../git/env.ts';
import type { TlsSettings } from '../git/http.ts';
import { getObject, getString, parseJsonObject } from '../json/index.ts';

/** User name that Azure container registries expect with a token. */
const AZURE_USERNAME = '00000000-0000-0000-0000-000000000000';

/** What is needed to log in at a repository. */
export interface HelmCredentials {
  username: string;
  password: string;
  /** File with the certificate authorities for the server; empty for the ones of the system. */
  caFile: string;
  /** Client certificate and key in PEM format; empty when there is none. */
  cert: string;
  key: string;
  insecure: boolean;
}

/** The credentials of a repository. Fetches a token where Azure workload identity is used. */
export async function helmCredentials(
  repo: Repository,
  context: CredentialContext,
  signal?: AbortSignal,
): Promise<HelmCredentials> {
  const url = repo.repo ?? '';
  const isAzure = repo.useAzureWorkloadIdentity === true;
  return {
    username: isAzure ? AZURE_USERNAME : (repo.username ?? ''),
    password: isAzure ? await azurePassword(url, repo, context, signal) : (repo.password ?? ''),
    caFile: await certificateBundleFor(url, context.trust),
    cert: repo.tlsClientCertData ?? '',
    key: repo.tlsClientCertKey ?? '',
    insecure: repo.insecure === true,
  };
}

/**
 * The login of the user who runs this process for a registry, from the configuration of Docker. Programs that keep
 * passwords for Docker are not asked.
 */
export async function dockerLogin(
  registry: string,
  env: Environment = process.env,
): Promise<{ username: string; password: string } | undefined> {
  const file = join(env['DOCKER_CONFIG'] || join(homedir(), '.docker'), 'config.json');
  const logins = await readFile(file, 'utf8')
    .then((text) => getObject(parseJsonObject(text), 'auths') ?? {})
    .catch(() => ({}));
  // Docker Hub has another name there.
  const host = registry === 'registry-1.docker.io' ? 'index.docker.io' : registry;
  for (const [address, login] of Object.entries(logins)) {
    if (address.replace(/^https?:\/\//, '').split('/')[0] !== host) continue;
    const [, username, password] =
      /^([^:]+):(.*)$/s.exec(Buffer.from(getString(login, 'auth'), 'base64').toString('utf8')) ?? [];
    if (username !== undefined && password !== undefined) return { username, password };
  }
  return undefined;
}

async function azurePassword(
  url: string,
  repo: Repository,
  context: CredentialContext,
  signal: AbortSignal | undefined,
): Promise<string> {
  const [host = ''] = url.replace(/^oci:\/\//, '').split('/');
  return context.tokens.azureContainerRegistry(host, await helmTls(repo, context), signal);
}

/** TLS settings for requests to a Helm repository or registry. */
export const helmTls = (repo: Repository, context: CredentialContext): Promise<TlsSettings> =>
  tlsSettingsFor(
    withScheme(repo.repo ?? ''),
    {
      insecure: repo.insecure === true,
      clientCertificate:
        repo.tlsClientCertData && repo.tlsClientCertKey
          ? { cert: repo.tlsClientCertData, key: repo.tlsClientCertKey }
          : undefined,
    },
    context.trust,
  );

const withScheme = (url: string): string => (url.includes('://') ? url : `oci://${url}`);
