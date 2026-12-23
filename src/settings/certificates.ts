/** TLS certificates and SSH host keys that Argo CD trusts when it connects to repositories. */
import { createHash } from 'node:crypto';
import type { RepositoryCertificate } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import {
  decodeCertificate,
  isValidHostname,
  matchHostname,
  parseSshKnownHosts,
  parseTlsCertificates,
  splitKnownHostsEntry,
} from '../git/certs.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { Logger } from '../log.ts';
import type { SettingsManager } from './manager.ts';
import { configMapData } from './objects.ts';
import { subjectOf } from './x509-name.ts';

const TLS_CONFIG_MAP = 'argocd-tls-certs-cm';
const SSH_CONFIG_MAP = 'argocd-ssh-known-hosts-cm';
const SSH_KEY = 'ssh_known_hosts';

/** Selects certificates. What is missing, empty or `*` selects everything. */
export interface CertificateSelector {
  /** A shell pattern. */
  readonly hostNamePattern?: string;
  /** `ssh`, or `https` or `tls`. */
  readonly certType?: string;
  /** Such as `ssh-rsa`; for SSH host keys only. */
  readonly certSubType?: string;
}

interface HostKey {
  readonly host: string;
  readonly subType: string;
  readonly data: string;
}

const KEY_TYPES = new Set([
  'ssh-rsa',
  'ssh-dss',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'ssh-ed25519',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'sk-ssh-ed25519@openssh.com',
  'ssh-mldsa-44',
  'ssh-mldsa-65',
  'ssh-mldsa-87',
]);

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

const selects = (type: string | undefined, ...names: string[]): boolean =>
  !type || type === '*' || names.includes(type);

const isSelected = (key: HostKey, selector: CertificateSelector): boolean =>
  matchHostname(key.host, selector.hostNamePattern ?? '') && selects(selector.certSubType, key.subType);

/** The fingerprint of a host key. Throws INVALID_ARGUMENT when it is not valid or of another type than it says. */
function fingerprintOf({ host, subType, data }: HostKey): string {
  const fields = `${host} ${subType} ${data}`.split(/[ \t]+/).filter((field) => field !== '');
  if (fields.length < 3) throw invalid('ssh: invalid entry in known_hosts data');
  const [, wanted = '', key = ''] = fields[0]?.startsWith('@') ? fields.slice(1) : fields;
  const blob = bytesOf(key);
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : blob.length;
  if (4 + length > blob.length) throw invalid('ssh: short read');
  const type = blob.toString('latin1', 4, 4 + length);
  if (!KEY_TYPES.has(type)) throw invalid(`ssh: unknown key algorithm: ${type}`);
  if (type !== wanted)
    throw invalid(
      `ssh: known hosts key type mismatch: human-readable type ${quote(wanted)}, encoded type ${quote(type)}`,
    );
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

function bytesOf(base64: string): Buffer {
  const digits = base64.replace(/=+$/, '');
  const wrong = digits.search(/[^A-Za-z0-9+/]/);
  if (wrong >= 0 || base64.length % 4 !== 0 || base64.length - digits.length > 2) {
    const at = wrong >= 0 ? wrong : base64.length - (base64.length % 4);
    throw invalid(`illegal base64 data at input byte ${at}`);
  }
  return Buffer.from(base64, 'base64');
}

const ALGORITHMS: Readonly<Record<string, string>> = {
  rsa: 'rsa',
  dsa: 'dsa',
  ec: 'ecdsa',
  ed25519: 'ed25519',
};

function describe(serverName: string, pem: string): RepositoryCertificate {
  const certificate = { serverName, certType: 'https', certData: null };
  try {
    const x509 = decodeCertificate(pem);
    // The original shows algorithms that it does not know as 0.
    const certSubType = ALGORITHMS[x509.publicKey.asymmetricKeyType ?? ''] ?? '0';
    return { ...certificate, certSubType, certInfo: subjectOf(x509) };
  } catch (error) {
    return { ...certificate, certSubType: 'invalid', certInfo: errorMessage(error) };
  }
}

/** Reads the certificates and host keys from memory and stores them in ConfigMaps. */
export class Certificates {
  readonly #settings: SettingsManager;
  readonly #logger: Logger;

  constructor(settings: SettingsManager, logger: Logger) {
    this.#settings = settings;
    this.#logger = logger;
  }

  #hostKeys(): HostKey[] {
    const data = configMapData(this.#settings.store.getConfigMap(SSH_CONFIG_MAP));
    return parseSshKnownHosts(data.get(SSH_KEY) ?? '').map(splitKnownHostsEntry);
  }

  #tlsCertificates(): Map<string, string> {
    return new Map(configMapData(this.#settings.store.getConfigMap(TLS_CONFIG_MAP)));
  }

  /** Describes certificates and host keys, without their data. */
  list(selector: CertificateSelector = {}): RepositoryCertificate[] {
    const certificates: RepositoryCertificate[] = [];
    if (selects(selector.certType, 'ssh')) {
      for (const key of this.#hostKeys().filter((key) => isSelected(key, selector))) {
        certificates.push({
          serverName: key.host,
          certType: 'ssh',
          certSubType: key.subType,
          certData: null,
          certInfo: this.#fingerprint(key),
        });
      }
    }
    if (selects(selector.certType, 'https', 'tls')) {
      for (const [host, pem] of this.#tlsCertificates()) {
        if (!matchHostname(host, selector.hostNamePattern ?? '')) continue;
        certificates.push(...tolerantCertificates(pem).map((entry) => describe(host, entry)));
      }
    }
    return certificates;
  }

  #fingerprint(key: HostKey): string {
    try {
      return fingerprintOf(key);
    } catch (error) {
      const { host, subType } = key;
      this.#logger.warn(
        `Could not parse SSH known hosts key for host ${quote(host)} of type ${quote(subType)}: ${errorMessage(error)}`,
      );
      return '';
    }
  }

  /**
   * Stores certificates and host keys, or nothing when one of them is not valid. With `upsert`, other data for the
   * same server is replaced. Returns what is new or has changed.
   */
  async create(
    certificates: readonly RepositoryCertificate[],
    upsert: boolean,
    signal?: AbortSignal,
  ): Promise<RepositoryCertificate[]> {
    const keys = this.#hostKeys();
    const tls = this.#tlsCertificates();
    const createdKeys: RepositoryCertificate[] = [];
    const created: RepositoryCertificate[] = [];
    let hasNewCertificates = false;
    for (const certificate of certificates) {
      checkServerName(certificate);
      const { certType, serverName } = certificate;
      if (certType === 'ssh') {
        const added = addHostKey(keys, certificate, upsert);
        if (added) {
          createdKeys.push(added);
          created.push(added);
        }
      } else if (certType === 'https') {
        const added = addTlsCertificate(tls, certificate, upsert);
        hasNewCertificates ||= added !== undefined;
        for (const pem of added ?? [])
          created.push({ serverName, certType, certSubType: '', certData: base64Of(pem), certInfo: '' });
      } else throw invalid(`unknown certificate type: ${certType}`);
    }
    if (createdKeys.length > 0) await this.#saveHostKeys(keys, signal);
    if (hasNewCertificates) await this.#settings.updateConfigMap(TLS_CONFIG_MAP, tls, signal);
    return created;
  }

  /** Forgets the selected certificates and host keys, and returns them. */
  async remove(selector: CertificateSelector, signal?: AbortSignal): Promise<RepositoryCertificate[]> {
    const removed: RepositoryCertificate[] = [];
    const kept: HostKey[] = [];
    const hosts: string[] = [];
    let hasRemovedKeys = false;
    if (selects(selector.certType, 'ssh')) {
      for (const key of this.#hostKeys()) {
        if (!isSelected(key, selector)) {
          kept.push(key);
          continue;
        }
        hasRemovedKeys = true;
        const { host: serverName, subType: certSubType, data } = key;
        removed.push({ serverName, certType: 'ssh', certSubType, certData: base64Of(data), certInfo: '' });
      }
    }
    if (selects(selector.certType, 'https', 'tls')) {
      for (const [serverName, text] of this.#tlsCertificates()) {
        if (!matchHostname(serverName, selector.hostNamePattern ?? '')) continue;
        hosts.push(serverName);
        for (const pem of parseTlsCertificates(text))
          removed.push({
            serverName,
            certType: 'https',
            certSubType: '',
            certData: base64Of(pem),
            certInfo: '',
          });
      }
    }
    if (hasRemovedKeys) await this.#saveHostKeys(kept, signal);
    if (hosts.length > 0) {
      const changes = new Map(hosts.map((host) => [host, undefined] as const));
      await this.#settings.updateConfigMap(TLS_CONFIG_MAP, changes, signal);
    }
    return removed;
  }

  #saveHostKeys(keys: readonly HostKey[], signal: AbortSignal | undefined): Promise<void> {
    const text = keys.map(({ host, subType, data }) => `${host} ${subType} ${data}`).join('\n');
    return this.#settings.updateConfigMap(SSH_CONFIG_MAP, new Map([[SSH_KEY, `${text}\n`]]), signal);
  }
}

const base64Of = (text: string): string => Buffer.from(text).toString('base64');
const dataOf = ({ certData }: RepositoryCertificate): string =>
  Buffer.from(certData ?? '', 'base64').toString('utf8');

/** The certificates of a server; none when they cannot be read. */
function tolerantCertificates(text: string): string[] {
  try {
    return parseTlsCertificates(text);
  } catch {
    return [];
  }
}

function checkServerName({ certType, serverName }: RepositoryCertificate): void {
  const host = certType === 'ssh' ? (/^\[(.*)]:\d+$/.exec(serverName)?.[1] ?? serverName) : serverName;
  if ((certType === 'ssh' || certType === 'https') && !isValidHostname(host))
    throw invalid(`invalid hostname in request: ${host}`);
}

/** Adds or replaces a host key. Returns `undefined` when it was there already. */
function addHostKey(
  keys: HostKey[],
  certificate: RepositoryCertificate,
  upsert: boolean,
): RepositoryCertificate | undefined {
  const { serverName: host, certSubType: subType } = certificate;
  const key: HostKey = { host, subType, data: dataOf(certificate) };
  const index = keys.findIndex((known) => known.host === host && known.subType === subType);
  const known = keys[index];
  if (known && known.data !== key.data && !upsert)
    throw invalid(`key for '${host}' (subtype: '${subType}') already exists, and upsert was not specified`);
  if (/[\r\n]/.test(key.data)) throw invalid('ssh: invalid entry in known_hosts data');
  const certInfo = fingerprintOf(key);
  if (known?.data === key.data) return undefined;
  if (known) keys[index] = key;
  else keys.push(key);
  return { ...certificate, certInfo };
}

/** Adds or replaces the certificates of a server. Returns `undefined` when they were there already. */
function addTlsCertificate(
  tls: Map<string, string>,
  certificate: RepositoryCertificate,
  upsert: boolean,
): string[] | undefined {
  const { serverName } = certificate;
  const data = dataOf(certificate);
  const known = tls.get(serverName);
  if (known !== undefined && known !== data && !upsert)
    throw invalid(`TLS certificate for server '${serverName}' already exists, and upsert was not specified`);
  const pems = parseTlsCertificates(data);
  if (pems.length === 0) throw invalid('no valid PEM data received');
  for (const pem of pems) decodeCertificate(pem);
  if (known === data) return undefined;
  tls.set(serverName, data);
  return pems;
}
