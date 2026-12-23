/** Talks to the servers of config management plugins, which run as sidecars and listen on Unix sockets. */

import { readdir } from 'node:fs/promises';
import { connect as connectSocket } from 'node:net';
import { basename, relative } from 'node:path';
import { throwIfAborted } from '../async.ts';
import { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import type { CallOptions } from '../rpc/call.ts';
import { RpcClient } from '../rpc/client.ts';
import type { AppStreamRequest } from '../rpc/messages.ts';
import type { ConfigManagementPluginService } from '../rpc/services.ts';
import { wrapCause } from '../settings/status-error.ts';
import { maxMessageSize, PLUGIN_SERVICE } from './plugin-protocol.ts';
import { archivePieces } from './stream.ts';
import { packDirectory } from './tar.ts';
import type { ParameterAnnouncement } from './types.ts';

/** Larger than in the original, which sends 1 KiB; servers accept any size. */
const pieceSize = (): number =>
  new EnvironmentReader(process.env).integer('ARGOCD_CMP_CHUNK_SIZE', 64 * 1024, 1);

/** Files that are ready to be sent to a plugin. Close it to delete the archive. */
export interface PluginFiles {
  messages(): AsyncIterable<AppStreamRequest>;
  close(): Promise<void>;
}

/**
 * Packs the files for a plugin.
 *
 * @param appPath Directory of the application, below `root`.
 * @param env Variables for the plugin as `NAME=value`.
 * @param excluded Patterns of files that are not sent.
 */
export async function packForPlugin(
  appPath: string,
  root: string,
  env: readonly string[],
  excluded: readonly string[],
  signal?: AbortSignal,
): Promise<PluginFiles> {
  const archive = await packDirectory(root, { exclude: excluded, signal }).catch((error: unknown) => {
    throwIfAborted(signal);
    throw wrapCause('error compressing repo files', error);
  });
  if (archive.files === 0) {
    await archive.close();
    throw new ArgoError('INVALID_ARGUMENT', `no files to send(${root})`);
  }
  const metadata = {
    appName: basename(appPath),
    appRelPath: relative(root, appPath) || '.',
    checksum: archive.checksum,
    size: archive.size,
    env: env.flatMap((entry) => {
      const at = entry.indexOf('=');
      return at < 0 ? [] : [{ name: entry.slice(0, at), value: entry.slice(at + 1) }];
    }),
  };
  return {
    async *messages() {
      yield { metadata };
      for await (const chunk of archivePieces(archive, pieceSize())) yield { file: { chunk } };
    },
    close: () => archive.close(),
  };
}

/** The names of the sockets in a directory, in order. */
export async function listSockets(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isSocket())
    .map((entry) => entry.name)
    .sort();
}

/** What a plugin tells about its configuration. */
export interface PluginConfiguration {
  /** The plugin can tell which sources it supports. */
  isDiscoveryConfigured: boolean;
  /** The plugin gets the credentials of the repository. */
  provideGitCreds: boolean;
}

/** Whether a plugin supports a source. */
export interface PluginMatch {
  isSupported: boolean;
  isDiscoveryEnabled: boolean;
}

const callOptions = (signal: AbortSignal | undefined): CallOptions => (signal ? { signal } : {});

/** A connection to the server of one plugin. */
export class PluginClient {
  readonly #client: RpcClient;
  readonly #service: ConfigManagementPluginService;

  private constructor(socketPath: string) {
    this.#client = new RpcClient({
      address: `unix:${socketPath}`,
      tls: false,
      maxMessageSize: maxMessageSize(),
      attempts: 3,
    });
    this.#service = this.#client.service(PLUGIN_SERVICE);
  }

  /** Connects to a socket. Throws when nothing listens there. */
  static async connect(socketPath: string): Promise<PluginClient> {
    await probe(socketPath);
    return new PluginClient(socketPath);
  }

  /** Asks for the configuration of the plugin. */
  async configuration(signal?: AbortSignal): Promise<PluginConfiguration> {
    const { isDiscoveryConfigured = false, provideGitCreds = false } =
      await this.#service.checkPluginConfiguration(callOptions(signal));
    return { isDiscoveryConfigured, provideGitCreds };
  }

  /** Asks whether the plugin supports the files. */
  async matches(files: PluginFiles, signal?: AbortSignal): Promise<PluginMatch> {
    const answer = await this.#service.matchRepository(files.messages(), callOptions(signal));
    const { isSupported = false, isDiscoveryEnabled = false } = answer;
    return { isSupported, isDiscoveryEnabled };
  }

  /** Generates manifests; each text can hold several. */
  async manifests(files: PluginFiles, signal?: AbortSignal): Promise<string[]> {
    return (await this.#service.generateManifest(files.messages(), callOptions(signal))).manifests ?? [];
  }

  /** Asks which parameters the plugin accepts. */
  async parameters(files: PluginFiles, signal?: AbortSignal): Promise<ParameterAnnouncement[]> {
    const answer = await this.#service.getParametersAnnouncement(files.messages(), callOptions(signal));
    return answer.parameterAnnouncements ?? [];
  }

  /** Closes the connection. */
  close(): Promise<void> {
    return this.#client.close();
  }
}

/** Without this, calls to a plugin that is gone would wait for it. */
function probe(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const reasons: Record<string, string> = {
        ENOENT: 'no such file or directory',
        ECONNREFUSED: 'connection refused',
        EACCES: 'permission denied',
      };
      const reason = reasons[error.code ?? ''] ?? error.message;
      reject(new ArgoError('UNAVAILABLE', `error dial proxy: dial unix ${socketPath}: connect: ${reason}`));
    });
  });
}
