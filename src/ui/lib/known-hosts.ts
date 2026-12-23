/** Reads the file format of the known hosts of SSH. */
import type { RepositoryCertificate } from '../../api/types.ts';
import { ArgoError } from '../../errors.ts';

const KEY_TYPE = /^(ssh-[a-z0-9]+|ecdsa-[a-z0-9-]+|sk-[a-z0-9@.-]+)$/i;
/** Hosts with another port stand in brackets, other patterns say nothing about one host. */
const HOST = /^(\[[\w.:-]+\]:\d+|[\w.:-]+)$/;

/** Bytes of a text as Base64, the form in which JSON carries them. */
export function toBase64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** One entry for each host of each line. The output of `ssh-keyscan` can be used as it is. */
export function parseKnownHosts(text: string): RepositoryCertificate[] {
  const entries: RepositoryCertificate[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const [hosts = '', type = '', key] = trimmed.split(/\s+/);
    const names = hosts.split(',');
    if (!key || !KEY_TYPE.test(type) || !names.every((name) => HOST.test(name)))
      throw new ArgoError('INVALID_ARGUMENT', `Line ${index + 1} is no entry of a known_hosts file`);
    for (const serverName of names)
      entries.push({ serverName, certType: 'ssh', certSubType: type, certData: toBase64(key), certInfo: '' });
  }
  if (entries.length === 0) throw new ArgoError('INVALID_ARGUMENT', 'Paste at least one entry');
  return entries;
}
