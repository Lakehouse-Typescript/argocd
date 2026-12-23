/** Certificates and versions of TLS for the servers, and for connections to the repo server. */
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { type ConnectionOptions, createSecureContext, type SecureVersion, type TlsOptions } from 'node:tls';
import type { Cli } from '../cli/cli.ts';
import type { FlagValues } from '../cli/parser/flags.ts';
import { ArgoError, errorMessage, withContext, wrapError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { Logger } from '../log.ts';
import { isMissing } from '../repo/files.ts';
import { generateSelfSigned, type KeyPair, parseKeyPair } from '../settings/key-pair.ts';
import type { RepoServerOptions, serverTlsFlags } from './flags.ts';

const VERSIONS: Readonly<Record<string, SecureVersion>> = {
  '1.0': 'TLSv1',
  '1.1': 'TLSv1.1',
  '1.2': 'TLSv1.2',
  '1.3': 'TLSv1.3',
};

const OLD_VERSIONS = ['1.0', '1.1', '1.2'];

/** The cipher suites of Go: which versions have them, and their names in OpenSSL. */
const CIPHERS: readonly (readonly [name: string, versions: readonly string[], openSslName: string])[] = [
  ['TLS_AES_128_GCM_SHA256', ['1.3'], 'TLS_AES_128_GCM_SHA256'],
  ['TLS_AES_256_GCM_SHA384', ['1.3'], 'TLS_AES_256_GCM_SHA384'],
  ['TLS_CHACHA20_POLY1305_SHA256', ['1.3'], 'TLS_CHACHA20_POLY1305_SHA256'],
  ['TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA', OLD_VERSIONS, 'ECDHE-ECDSA-AES128-SHA'],
  ['TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA', OLD_VERSIONS, 'ECDHE-ECDSA-AES256-SHA'],
  ['TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA', OLD_VERSIONS, 'ECDHE-RSA-AES128-SHA'],
  ['TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA', OLD_VERSIONS, 'ECDHE-RSA-AES256-SHA'],
  ['TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256', ['1.2'], 'ECDHE-ECDSA-AES128-GCM-SHA256'],
  ['TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384', ['1.2'], 'ECDHE-ECDSA-AES256-GCM-SHA384'],
  ['TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', ['1.2'], 'ECDHE-RSA-AES128-GCM-SHA256'],
  ['TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384', ['1.2'], 'ECDHE-RSA-AES256-GCM-SHA384'],
  ['TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256', ['1.2'], 'ECDHE-RSA-CHACHA20-POLY1305'],
  ['TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256', ['1.2'], 'ECDHE-ECDSA-CHACHA20-POLY1305'],
];

const DEFAULT_CIPHER = 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384';

/** The names of curves that Go, OpenSSL and Kubernetes use, and the ones of OpenSSL for them. */
const CURVES: ReadonlyMap<string, string> = new Map([
  ['SecP256r1MLKEM768', 'SecP256r1MLKEM768'],
  ['SecP384r1MLKEM1024', 'SecP384r1MLKEM1024'],
  ['X25519MLKEM768', 'X25519MLKEM768'],
  ['X25519', 'X25519'],
  ...['256', '384', '521'].flatMap((size) =>
    ['P', 'CurveP', 'P-'].map((prefix): [string, string] => [prefix + size, `P-${size}`]),
  ),
]);

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

type TlsVersions = Pick<TlsOptions, 'minVersion' | 'maxVersion' | 'ciphers' | 'ecdhCurve'>;

/** The versions, ciphers and curves that the flags choose. `--tlsciphers list` shows all ciphers and ends the program. */
export function tlsVersions(cli: Cli, flags: FlagValues<ReturnType<typeof serverTlsFlags>>): TlsVersions {
  const { tlsminversion: min, tlsmaxversion: max, tlscurvepreferences } = flags;
  const minVersion = versionOf('min', min);
  const maxVersion = versionOf('max', max);
  if (min > max)
    throw invalid(`minimum TLS version ${min} must not be higher than maximum TLS version ${max}`);
  let { tlsciphers } = flags;
  if (min === '1.3') {
    if (tlsciphers !== DEFAULT_CIPHER)
      cli.log.warn('TLSv1.3 cipher suites are not configurable, ignoring value of --tlsciphers');
    tlsciphers = '';
  }
  if (tlsciphers === 'list') {
    cli.printLine('Supported TLS ciphers:');
    for (const [name, versions] of CIPHERS) cli.printLine(`* ${name} (TLS versions: ${versions.join(', ')})`);
    return cli.exit(0);
  }
  const curves = curvesOf(tlscurvepreferences);
  return {
    ...(minVersion && { minVersion }),
    ...(maxVersion && { maxVersion }),
    ciphers: cipherList(tlsciphers, min < '1.2'),
    ...(curves !== '' && { ecdhCurve: curves }),
  };
}

function versionOf(limit: 'min' | 'max', text: string): SecureVersion | undefined {
  if (text === '') return undefined;
  const version = Object.hasOwn(VERSIONS, text) ? VERSIONS[text] : undefined;
  if (version !== undefined) return version;
  const problem = `${text} is not valid TLS version`;
  throw invalid(`error retrieving TLS version by ${limit} version ${quote(text)}: ${problem}`);
}

/** The list for OpenSSL. The ciphers of TLS 1.3 are always in it, as they cannot be chosen in Go. */
function cipherList(text: string, isOldAllowed: boolean): string {
  const chosen = (text === '' ? [] : text.split(':')).map((name) => {
    const cipher = CIPHERS.find(([other]) => other === name.trim());
    if (cipher === undefined)
      throw invalid(`error retrieving TLS cipher suites: invalid cipher suite specified: ${name}`);
    return cipher;
  });
  const modern = CIPHERS.filter(([, [version]]) => version === '1.3');
  const names = new Set([...modern, ...chosen].map(([, , openSslName]) => openSslName));
  // OpenSSL has turned versions before 1.2 off unless this is part of the list.
  return [...names, ...(isOldAllowed ? ['@SECLEVEL=0'] : [])].join(':');
}

function curvesOf(text: string): string {
  const names = text.split(':').map((name) => name.trim());
  const curves = names
    .filter((name) => name !== '')
    .map((name) => {
      const curve = CURVES.get(name);
      if (curve === undefined)
        throw invalid(`error retrieving TLS curve preferences: invalid TLS curve preference: ${name}`);
      return curve;
    });
  return curves.join(':');
}

/** The directory for certificates of Argo CD's own servers. */
export const configPath = (cli: Cli): string => cli.env['ARGOCD_APP_CONF_PATH'] || '/app/config';

/** Loads the certificate of a server from a directory, or makes one that is only valid until the program ends. */
export async function serverKeyPair(cli: Cli, directory: string, hosts: readonly string[]): Promise<KeyPair> {
  const [certFile, keyFile] = [`${directory}/tls.crt`, `${directory}/tls.key`];
  const [certificate, privateKey] = await Promise.all([
    readIfThere(certFile, cli.log),
    readIfThere(keyFile, cli.log),
  ]);
  if (certificate === undefined || privateKey === undefined) {
    cli.log.info('Generating self-signed TLS certificate for this session');
    return generateSelfSigned({ hosts, organization: 'Argo CD' });
  }
  const files = `cert=${certFile} and key=${keyFile}`;
  cli.log.info(`Loading TLS configuration from ${files}`);
  try {
    return parseKeyPair(certificate, privateKey);
  } catch (error) {
    throw wrapError(`unable to initialize TLS configuration with ${files}`, error);
  }
}

async function readIfThere(path: string, logger: Logger): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (!isMissing(error)) logger.warn(`could not read TLS cert from ${path}: ${errorMessage(error)}`);
    return undefined;
  }
}

/** The certificates in files. Files that do not exist are skipped. */
export async function loadAuthorities(paths: readonly string[], logger: Logger): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    logger.info(`Loading CA information from ${path} and appending it to cert pool`);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isMissing(error)) continue;
      throw wrapError(`failure to load TLS certificates from ${path}`, error);
    }
    const certificates = certificatesIn(text);
    if (certificates.length === 0) throw invalid(`invalid cert data in ${path}`);
    found.push(...certificates);
  }
  return found;
}

/** The valid certificates in a PEM text; what else is there is skipped, as in Go. */
function certificatesIn(text: string): string[] {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return blocks.filter((block) => {
    try {
      return new X509Certificate(block).raw.length > 0;
    } catch {
      return false;
    }
  });
}

/** How the repo server recognizes its clients. */
export interface ClientChecks {
  readonly options: Pick<TlsOptions, 'ca' | 'requestCert' | 'rejectUnauthorized'>;
  /** The certificate with which the health check of the server itself connects. */
  readonly ownCertificate: KeyPair | undefined;
}

/** Lets only clients in that have a certificate of the given authority. Without the file, everybody may connect. */
export async function clientChecks(cli: Cli, caPath: string): Promise<ClientChecks> {
  if (caPath === '' || !existsSync(caPath)) return { options: {}, ownCertificate: undefined };
  const ca = await withContext('error loading client CA', loadAuthorities([caPath], cli.log));
  cli.log.info(`mTLS enabled for repo-server: requiring client certificates from CA=${caPath}`);
  const ownCertificate = await generateSelfSigned({
    hosts: ['argocd-repo-server-healthcheck'],
    organization: 'Argo CD Health Check',
    usage: 'client',
    isCa: true,
    curve: 'P-256',
    validForMs: 10 * 365 * 86_400_000,
  });
  cli.log.info('Generated ephemeral health-check client certificate (CN=)');
  return {
    options: { ca: [...ca, ownCertificate.certificate], requestCert: true, rejectUnauthorized: true },
    ownCertificate,
  };
}

type TlsSource = false | (() => Promise<ConnectionOptions>);

/**
 * How to connect to the repo server. `component` is the directory with its certificate for `--repo-server-strict-tls`.
 * The client certificate is read again when its files change.
 */
export async function repoServerTls(
  cli: Cli,
  component: string,
  flags: RepoServerOptions,
): Promise<TlsSource> {
  const certFile = flags['repo-server-client-cert-path'];
  const keyFile = flags['repo-server-client-cert-key-path'];
  const [certFlag, keyFlag] = ['--repo-server-client-cert-path', '--repo-server-client-cert-key-path'];
  if (certFile !== '' && keyFile === '')
    throw invalid(`${keyFlag} is required when ${certFlag} is specified`);
  if (keyFile !== '' && certFile === '')
    throw invalid(`${certFlag} is required when ${keyFlag} is specified`);
  const caPath = flags['repo-server-ca-cert-path'];
  let ca: string[] | undefined;
  if (caPath !== '')
    ca = await withContext('error loading repo-server CA', loadAuthorities([caPath], cli.log));
  if (flags['repo-server-plaintext']) return false;
  if (ca === undefined && flags['repo-server-strict-tls']) {
    const directory = `${configPath(cli)}/${component}/tls`;
    ca = await loadAuthorities([`${directory}/tls.crt`, `${directory}/ca.crt`], cli.log);
  }
  const check: ConnectionOptions = ca === undefined ? { rejectUnauthorized: false } : { ca };
  if (certFile === '') return async () => check;
  const certificate = new CertificateFiles(certFile, keyFile);
  await withContext('failed to load initial client certificate', certificate.load());
  return async () => ({ ...check, ...(await certificate.load()) });
}

/** A certificate and a key that others may replace while the program runs. */
class CertificateFiles {
  readonly #certFile: string;
  readonly #keyFile: string;
  #loaded: { version: string; options: ConnectionOptions } | undefined;

  constructor(certFile: string, keyFile: string) {
    this.#certFile = certFile;
    this.#keyFile = keyFile;
  }

  /** The current pair; nothing when there is no certificate. */
  async load(): Promise<ConnectionOptions> {
    if (!existsSync(this.#certFile)) return {};
    const files = [this.#certFile, this.#keyFile];
    const states = await Promise.all(files.map((file) => stat(file)));
    const version = states.map(({ mtimeMs, size, ino }) => `${mtimeMs}/${size}/${ino}`).join();
    if (this.#loaded?.version === version) return this.#loaded.options;
    const [cert = '', key = ''] = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    parseKeyPair(cert, key);
    const options = { cert, key };
    // Fails here rather than with every connection.
    createSecureContext(options);
    this.#loaded = { version, options };
    return options;
  }
}
