/**
 * Trust settings of repositories: TLS certificates by host name (`argocd-tls-certs-cm`) and SSH known hosts
 * (`argocd-ssh-known-hosts-cm`). The tools need files, so both are read from the directories where the config maps
 * are mounted, or written to a directory with {@link writeTrustData}.
 */

import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { join, resolve } from 'node:path';
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { matchPath } from '../glob/index.ts';
import { hostname } from '../gotemplate/url.ts';
import { isSshUrl, tryParseUrl } from './url.ts';

const BEGIN_CERTIFICATE = '-----BEGIN CERTIFICATE-----';
const END_CERTIFICATE = '-----END CERTIFICATE-----';
const MAX_CERTIFICATE_LINES = 128;
const MAX_ENTRIES = 256;
const KNOWN_HOSTS_NAME = 'ssh_known_hosts';

/** Where the trust settings are stored on disk. */
export interface TrustPaths {
  /** Directory with one PEM file per host name. */
  tlsDirectory: string;
  /** The SSH known hosts file. */
  knownHostsFile: string;
}

/** The locations from `ARGOCD_TLS_DATA_PATH` and `ARGOCD_SSH_DATA_PATH`, or those of the container image. */
export const trustPathsFromEnv = (env: Environment = process.env): TrustPaths => ({
  tlsDirectory: env['ARGOCD_TLS_DATA_PATH'] || '/app/config/tls',
  knownHostsFile: join(env['ARGOCD_SSH_DATA_PATH'] || '/app/config/ssh', KNOWN_HOSTS_NAME),
});

/** Writes the data of the two config maps below `directory` and returns the locations for the clients. */
export async function writeTrustData(
  directory: string,
  data: { tlsCertificates?: Readonly<Record<string, string>>; knownHosts?: string },
): Promise<TrustPaths> {
  const tlsDirectory = join(directory, 'tls');
  const knownHostsFile = join(directory, 'ssh', KNOWN_HOSTS_NAME);
  await mkdir(tlsDirectory, { recursive: true });
  await mkdir(join(directory, 'ssh'), { recursive: true });
  for (const [host, pem] of Object.entries(data.tlsCertificates ?? {})) {
    if (!isValidHostname(host)) {
      throw new ArgoError(
        'CONFIG_INVALID',
        `invalid server name ${JSON.stringify(host)} for a TLS certificate`,
      );
    }
    await writeFile(join(tlsDirectory, host), pem);
  }
  await writeFile(knownHostsFile, data.knownHosts ?? '');
  return { tlsDirectory, knownHostsFile };
}

/** True for a host name or IPv6 address; with `isFqdn` only for a full name that ends with a dot. */
export function isValidHostname(host: string, isFqdn = false): boolean {
  const label = '[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]';
  if (isFqdn) return new RegExp(`^(?:${label})(?:\\.(?:${label}))*\\.$`).test(host);
  const first = '[a-zA-Z0-9]|[a-zA-Z0-9_][a-zA-Z0-9-_]{0,61}[a-zA-Z0-9_]';
  const other = '[a-zA-Z0-9]|[a-zA-Z0-9_][a-zA-Z0-9-_]{0,61}[a-zA-Z0-9]';
  return new RegExp(`^(?:${first})(?:\\.(?:${other}))*\\.?$`).test(host) || isIPv6(host);
}

/** True when a host name matches a shell pattern in which brackets stand for themselves; an empty one matches all. */
export function matchHostname(host: string, pattern: string): boolean {
  try {
    return pattern === '' || matchPath(pattern.replace(/[[\]]/g, '\\$&'), host);
  } catch {
    return false;
  }
}

/** Splits PEM text into its certificates; text around them is ignored. */
export function parseTlsCertificates(text: string): string[] {
  const certificates: string[] = [];
  let current: string[] | undefined;
  for (const line of linesOf(text)) {
    if (!current) {
      if (line.startsWith(BEGIN_CERTIFICATE)) current = [line];
      continue;
    }
    current.push(line);
    if (current.length > MAX_CERTIFICATE_LINES) {
      throw new ArgoError('INVALID_ARGUMENT', 'maximum number of lines exceeded during certificate parsing');
    }
    if (!line.startsWith(END_CERTIFICATE)) continue;
    certificates.push(`${current.join('\n')}\n`);
    current = undefined;
    if (certificates.length > MAX_ENTRIES) throw new ArgoError('INVALID_ARGUMENT', 'limit exceeded');
  }
  return certificates;
}

/** Reads one PEM certificate. */
export function decodeCertificate(pem: string): X509Certificate {
  if (!pem.includes(BEGIN_CERTIFICATE)) {
    throw new ArgoError('INVALID_ARGUMENT', 'could not decode PEM data from input');
  }
  try {
    return new X509Certificate(pem);
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', 'could not parse X509 data from input', { cause: error });
  }
}

/** The lines of a known hosts file that hold an entry (host, key type and key). */
export function parseSshKnownHosts(text: string): string[] {
  const entries = linesOf(text).filter(isKnownHostsEntry);
  if (entries.length > MAX_ENTRIES) throw new ArgoError('INVALID_ARGUMENT', 'limit exceeded');
  return entries;
}

/** True when a line has the three fields of a known hosts entry; comments have not. */
export function isKnownHostsEntry(line: string): boolean {
  const entry = line.trim();
  return entry !== '' && !entry.startsWith('#') && entry.split(' ').length >= 3;
}

/** Splits a known hosts entry into host, key type and key data. */
export function splitKnownHostsEntry(entry: string): { host: string; subType: string; data: string } {
  const [, host, subType, data] = /^([^ ]*) ([^ ]*) (.*)$/s.exec(entry) ?? [];
  if (host === undefined || subType === undefined || data === undefined) {
    throw new ArgoError('INVALID_ARGUMENT', 'error while tokenizing input data');
  }
  return { host, subType, data };
}

/** The SHA-256 fingerprint of a public key such as `ssh-ed25519 AAAA...`, or `''` when it is not valid. */
export function sshFingerprint(key: string): string {
  const [type = '', data = ''] = key.trim().split(/[ \t]+/);
  const blob = Buffer.from(data, 'base64');
  const typeLength = blob.length >= 4 ? blob.readUInt32BE(0) : -1;
  if (typeLength < 0 || blob.toString('latin1', 4, 4 + typeLength) !== type) return '';
  return createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

/** The PEM certificates that are configured for a server name, or `undefined` when there are none. */
export async function certificatesFor(serverName: string, paths: TrustPaths): Promise<string | undefined> {
  const file = certificateFile(serverName, paths);
  if (file === undefined) return undefined;
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const certificates = parseTlsCertificates(text);
  if (certificates.length === 0) {
    throw new ArgoError('CONFIG_INVALID', 'no certificates found in existing file');
  }
  return certificates.join('');
}

/** The file with the certificates for the host of a repository URL, or `''` when there is no valid one. */
export async function certificateBundleFor(repoUrl: string, paths: TrustPaths): Promise<string> {
  if (isSshUrl(repoUrl)) return '';
  const url = tryParseUrl(repoUrl.includes('://') ? repoUrl : `protocol://${repoUrl}`);
  const host = url ? hostname(url.host) : '';
  if (host === '') return '';
  try {
    return (await certificatesFor(host, paths)) ? (certificateFile(host, paths) ?? '') : '';
  } catch {
    // Like in the original, a broken bundle means that only the system's certificates are used.
    return '';
  }
}

function certificateFile(serverName: string, paths: TrustPaths): string | undefined {
  const directory = resolve(paths.tlsDirectory);
  const name = serverName.split(':', 1)[0] ?? '';
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0'))
    return undefined;
  return join(directory, name);
}

/** The lines of a text like Go's `bufio.Scanner` splits them. */
function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
