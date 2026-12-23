/** The connection with the API server, as the flags, the environment and the local configuration describe it. */
import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { createSecureContext } from 'node:tls';
import { sleep } from '../async.ts';
import { EnvironmentReader } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { pathError } from '../files.ts';
import {
  type ClientExtra,
  Metadata,
  RpcClient,
  type ServiceName,
  type Services,
  Status,
  statusOf,
} from '../rpc/index.ts';
import { ARGO_CD_VERSION } from '../version.ts';
import type { Cli } from './cli.ts';
import { addressProblem, dial, type TlsSettings } from './dial.ts';
import { FatalError } from './exit.ts';
import { type LocalConfig, readLocalConfig, type ServerEntry } from './local-config.ts';

/** What decides how to connect. The defaults come from the flags. */
export interface ClientSettings {
  /** Address of the server, instead of the one in the configuration. */
  readonly server: string;
  readonly isPlainText: boolean;
  readonly isInsecure: boolean;
  readonly authToken: string;
  readonly isGrpcWeb: boolean;
  readonly grpcWebRootPath: string;
  /** Name of a context in the local configuration instead of the current one. */
  readonly context: string;
  /** Certificates of the server to log in to. With it, the local configuration is not used. */
  readonly entry?: ServerEntry;
}

/** Tries for calls when the server is not available. */
const ATTEMPTS = 3;
const MEBIBYTE = 1024 * 1024;

/** Where and how to connect, after all sources have been read. */
export interface Target {
  readonly address: string;
  readonly isPlainText: boolean;
  readonly isInsecure: boolean;
  readonly authToken: string;
  readonly refreshToken: string;
  readonly tls: TlsSettings | undefined;
  readonly isGrpcWeb: boolean;
  readonly grpcWebRootPath: string;
}

/** A connection with an API server. */
export class ApiClient implements AsyncDisposable {
  readonly target: Target;
  readonly #rpc: RpcClient;

  constructor(target: Target, rpc: RpcClient) {
    this.target = target;
    this.#rpc = rpc;
  }

  /** The methods of a service. */
  service<N extends ServiceName>(name: N): Services<ClientExtra>[N] {
    return this.#rpc.service(name);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#rpc.close();
  }
}

/** Connects with the server of a command. */
export async function connect(cli: Cli, settings: Partial<ClientSettings>): Promise<ApiClient> {
  try {
    return await new Connector(cli).connect(settings);
  } catch (error) {
    if (error instanceof FatalError) throw error;
    // Whatever is wrong here ends the program like a wrong flag.
    throw new FatalError(errorMessage(error), 1, { cause: error });
  }
}

class Connector {
  readonly #cli: Cli;
  #headers = new Metadata();

  constructor(cli: Cli) {
    this.#cli = cli;
  }

  async connect(given: Partial<ClientSettings>): Promise<ApiClient> {
    const { options, io } = this.#cli;
    const settings = settingsOf(this.#cli, given);
    const config = settings.entry === undefined ? readConfig(this.#cli) : undefined;
    if (settings.entry === undefined && usesCore(this.#cli, config, settings.context)) {
      const { startCoreServer } = await import('./core.ts');
      const { address } = await startCoreServer(this.#cli);
      return this.#open({ ...settings, server: address, isPlainText: true }, undefined);
    }
    const isForwarded = options['port-forward'] || options['port-forward-namespace'] !== '';
    if (!isForwarded) return this.#open(settings, config);
    const { forwardToServer } = await import('./port-forward.ts');
    const address = await forwardToServer(this.#cli, io.signal);
    return this.#open({ ...settings, server: address, isInsecure: true }, config);
  }

  async #open(settings: ClientSettings, config: LocalConfig | undefined): Promise<ApiClient> {
    const target = await resolveTarget(this.#cli, settings, config);
    this.#headers = parseHeaders(this.#cli.options.header);
    const client = await this.#clientFor(target);
    if (config === undefined || target.refreshToken === '') return client;
    const { refreshedToken } = await import('./sso.ts');
    const token = await refreshedToken(this.#cli, client, config, settings.context || config.currentContext);
    if (token === undefined) return client;
    await client[Symbol.asyncDispose]();
    const renewed = { ...target, isGrpcWeb: client.target.isGrpcWeb, authToken: token };
    return new ApiClient(renewed, this.#rpc(renewed));
  }

  /** Uses gRPC-Web when the server, or a proxy in front of it, does not understand gRPC. */
  async #clientFor(target: Target): Promise<ApiClient> {
    if (target.isGrpcWeb || target.grpcWebRootPath !== '') return new ApiClient(target, this.#rpc(target));
    const problem = addressProblem(target.address);
    if (problem !== undefined)
      throw new FatalError(
        `Failed to establish connection to ${target.address}: error dial proxy: dial tcp: ${problem}`,
      );
    let failure: unknown;
    let client: RpcClient | undefined;
    try {
      const socket = await this.#dial(target, 'h2');
      client = this.#rpc(target, socket);
      if (await this.#answers(client)) return new ApiClient(target, client);
    } catch (error) {
      failure = error;
    }
    const webTarget = { ...target, isGrpcWeb: true };
    const webClient = this.#rpc(webTarget, undefined, 1);
    if (await this.#answers(webClient)) {
      await client?.close();
      this.#cli.log.warn(
        'Failed to invoke grpc call. Use flag --grpc-web in grpc calls to suppress this warning message.',
      );
      return new ApiClient(webTarget, this.#rpc(webTarget));
    }
    await webClient.close();
    if (client !== undefined) return new ApiClient(target, client);
    throw new FatalError(`Failed to establish connection to ${target.address}: ${errorMessage(failure)}`);
  }

  async #answers(client: RpcClient): Promise<boolean> {
    try {
      await client.service('version.VersionService').version({ signal: this.#cli.signal });
      return true;
    } catch {
      return false;
    }
  }

  #dial({ address, tls }: Target, protocol: 'h2' | 'http/1.1', signal = this.#cli.signal): Promise<Socket> {
    return dial({ address, tls, protocol, env: this.#cli.env, signal });
  }

  #rpc(target: Target, socket?: Socket, attempts?: number): RpcClient {
    const { env, log, options } = this.#cli;
    const isWeb = target.isGrpcWeb || target.grpcWebRootPath !== '';
    let ready = socket;
    return new RpcClient({
      address: target.address,
      // The connection comes with its encryption, so that problems with certificates are reported like in Go.
      tls: false,
      grpcWeb: isWeb,
      rootPath: target.grpcWebRootPath,
      metadata: { ...Object.fromEntries(this.#headers), token: target.authToken },
      userAgent: `argocd-client/v${ARGO_CD_VERSION}`,
      maxMessageSize: new EnvironmentReader(env, log).integer('ARGOCD_GRPC_MAX_SIZE_MB', 200) * MEBIBYTE,
      attempts: attempts ?? Math.max(ATTEMPTS, isWeb ? options['http-retry-max'] + 1 : 0),
      connect: async (signal) => {
        const first = ready;
        ready = undefined;
        return first ?? this.#dial(target, isWeb ? 'http/1.1' : 'h2', signal);
      },
    });
  }
}

function readConfig({ options }: Cli): LocalConfig | undefined {
  try {
    return readLocalConfig(options.config);
  } catch (error) {
    if (options.core) throw error;
    throw new ArgoError('CONFIG_INVALID', `error reading local config: ${errorMessage(error)}`);
  }
}

/** True when the server runs in this process, because the flags or the context ask for it. */
function usesCore({ options }: Cli, config: LocalConfig | undefined, context: string): boolean {
  if (options.core) return true;
  try {
    return config?.resolve(context).server.core === true;
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `error resolving context: ${errorMessage(error)}`);
  }
}

function settingsOf({ options }: Cli, given: Partial<ClientSettings>): ClientSettings {
  return {
    server: options.server,
    isPlainText: options.plaintext,
    isInsecure: options.insecure,
    authToken: options['auth-token'],
    isGrpcWeb: options['grpc-web'],
    grpcWebRootPath: options['grpc-web-root-path'],
    context: options['argocd-context'],
    ...given,
  };
}

/** Flags win over the environment, which wins over the local configuration. */
async function resolveTarget(
  cli: Cli,
  settings: ClientSettings,
  config: LocalConfig | undefined,
): Promise<Target> {
  const { env } = cli;
  const context = config?.resolve(settings.context);
  const server = settings.entry ?? context?.server;
  const address = settings.server || env['ARGOCD_SERVER'] || server?.server || '';
  if (address === '') throw new ArgoError('CONFIG_INVALID', 'Argo CD server address unspecified');
  const isPlainText = settings.isPlainText || server?.['plain-text'] === true;
  const isInsecure = settings.isInsecure || server?.insecure === true;
  const isGrpcWeb = settings.isGrpcWeb || server?.['grpc-web'] === true;
  const tls = await tlsSettings(cli, server, isInsecure);
  return {
    address: isGrpcWeb || address.includes(':') ? address : `${address}:443`,
    isPlainText,
    isInsecure,
    authToken: settings.authToken.trim() || env['ARGOCD_AUTH_TOKEN'] || context?.user['auth-token'] || '',
    refreshToken: context?.user['refresh-token'] ?? '',
    tls: isPlainText ? undefined : tls,
    isGrpcWeb,
    grpcWebRootPath: settings.grpcWebRootPath || server?.['grpc-web-root-path'] || '',
  };
}

/** The certificates from the flags or from the local configuration. */
export async function tlsSettings(
  cli: Cli,
  server: ServerEntry | undefined,
  isInsecure: boolean,
): Promise<TlsSettings> {
  const caPath = cli.options['server-crt'];
  const caData = decodeBase64(server?.['certificate-authority-data'] ?? '');
  const configured = await contextCertificate(cli, server);
  const ca = caPath === '' ? caData : await readPem(cli, caPath);
  if (ca !== '' && !/-----BEGIN CERTIFICATE-----/.test(ca))
    throw new ArgoError('CONFIG_INVALID', 'credentials: failed to append certificates');
  const certificate = (await flagCertificate(cli)) ?? configured;
  if (certificate !== undefined) checkCertificate(certificate);
  return { isInsecure, certificate, ca: ca === '' ? undefined : ca };
}

type Certificate = NonNullable<TlsSettings['certificate']>;

async function flagCertificate(cli: Cli): Promise<Certificate | undefined> {
  const { 'client-crt': cert, 'client-crt-key': key } = cli.options;
  if (cert === '' && key === '') return undefined;
  if (cert === '' || key === '')
    throw new ArgoError(
      'CONFIG_INVALID',
      '--client-crt and --client-crt-key must always be specified together',
    );
  return { cert: await readPem(cli, cert), key: await readPem(cli, key) };
}

/** The certificate of a context, from its files or from the configuration itself. */
export async function contextCertificate(
  cli: Cli,
  server: ServerEntry | undefined,
): Promise<Certificate | undefined> {
  const certPath = server?.['client-certificate'] ?? '';
  const keyPath = server?.['client-certificate-key'] ?? '';
  const certData = server?.['client-certificate-data'] ?? '';
  const keyData = server?.['client-certificate-key-data'] ?? '';
  const invalid = (names: string): ArgoError =>
    new ArgoError('CONFIG_INVALID', `${names} must always be specified together`);
  if (certPath !== '' && keyPath !== '')
    return { cert: await readPem(cli, certPath), key: await readPem(cli, keyPath) };
  if (certPath !== '' || keyPath !== '') throw invalid('client-certificate and client-certificate-key');
  if (certData !== '' && keyData !== '') return { cert: decodeBase64(certData), key: decodeBase64(keyData) };
  if (certData !== '' || keyData !== '')
    throw invalid('client-certificate-data and client-certificate-key-data');
  return undefined;
}

const readPem = async (cli: Cli, path: string): Promise<string> => {
  try {
    return await readFile(cli.path(path), 'utf8');
  } catch (error) {
    throw pathError('open', path, error);
  }
};

function decodeBase64(text: string): string {
  if (!/^[A-Za-z0-9+/\r\n]*={0,2}[\r\n]*$/.test(text))
    throw new ArgoError('CONFIG_INVALID', 'illegal base64 data in the certificates of the configuration');
  return Buffer.from(text, 'base64').toString('utf8');
}

function checkCertificate(certificate: Certificate): void {
  if (!certificate.cert.includes('-----BEGIN CERTIFICATE-----'))
    throw new ArgoError('CONFIG_INVALID', 'tls: failed to find any PEM data in certificate input');
  if (!/-----BEGIN .*PRIVATE KEY-----/.test(certificate.key))
    throw new ArgoError('CONFIG_INVALID', 'tls: failed to find any PEM data in key input');
  try {
    createSecureContext(certificate);
  } catch {
    // The reason of OpenSSL could have parts of the key.
    throw new ArgoError('CONFIG_INVALID', 'tls: private key does not match public key');
  }
}

/** Reads the values of `--header`. */
export function parseHeaders(headers: readonly string[]): Metadata {
  const metadata = new Metadata();
  for (const header of headers) {
    const at = header.indexOf(':');
    if (at <= 0)
      // Only the first word, because the rest could be a secret.
      throw new FatalError(`additional headers must be colon(:)-separated: ${header.split(/[ =]/, 1)[0]}`);
    metadata.append(header.slice(0, at).toLowerCase(), header.slice(at + 1).trim());
  }
  return metadata;
}

/** Starts a stream again whenever it ends, until the signal is aborted. */
export async function* watchForever<T>(open: () => AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  while (!signal.aborted) {
    try {
      yield* open();
    } catch (error) {
      const { code } = statusOf(error);
      if (signal.aborted || code === Status.Canceled || code === Status.DeadlineExceeded) return;
    }
    await sleep(1000, signal).catch(() => {});
  }
}
