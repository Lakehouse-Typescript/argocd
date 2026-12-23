/** Talks to the servers of config management plugins, which run as sidecars and listen on Unix sockets. */
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { connect as connectSocket } from 'node:net';
import { basename, relative } from 'node:path';
import { Client, type ClientWritableStream, credentials, Metadata, type ServiceError } from '@grpc/grpc-js';
import { retry, throwIfAborted } from '../async.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { numberFromEnv } from '../git/env.ts';
import { wrapCause } from '../settings/status-error.ts';
import {
  callError,
  checkConfiguration,
  generateManifest,
  getParameters,
  matchRepository,
  messageLimits,
  type PluginConfiguration,
  type PluginMatch,
  type PluginMethod,
  type PluginRequest,
} from './plugin-protocol.ts';
import { archivePieces } from './stream.ts';
import { packDirectory } from './tar.ts';
import type { ParameterAnnouncement } from './types.ts';

/** Larger than in the original, which sends 1 KiB; servers accept any size. */
const pieceSize = (): number => numberFromEnv(process.env, 'ARGOCD_CMP_CHUNK_SIZE', 64 * 1024, 1);

/** Files that are ready to be sent to a plugin. Close it to delete the archive. */
export interface PluginFiles {
  messages(): AsyncIterable<PluginRequest>;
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

/** A connection to the server of one plugin. */
export class PluginClient {
  readonly #client: Client;

  private constructor(socketPath: string) {
    this.#client = new Client(`unix:${socketPath}`, credentials.createInsecure(), messageLimits());
  }

  /** Connects to a socket. Throws when nothing listens there. */
  static async connect(socketPath: string): Promise<PluginClient> {
    await probe(socketPath);
    return new PluginClient(socketPath);
  }

  /** Asks for the configuration of the plugin. */
  configuration(signal?: AbortSignal): Promise<PluginConfiguration> {
    const isRetryable = (error: unknown): boolean => isArgoError(error, 'UNAVAILABLE');
    return retry(() => this.#ask(signal), { attempts: 3, delayMs: 1000, isRetryable, signal });
  }

  /** Asks whether the plugin supports the files. */
  matches(files: PluginFiles, signal?: AbortSignal): Promise<PluginMatch> {
    return this.#send(matchRepository, files, signal);
  }

  /** Generates manifests; each text can hold several. */
  async manifests(files: PluginFiles, signal?: AbortSignal): Promise<string[]> {
    return (await this.#send(generateManifest, files, signal)).manifests;
  }

  /** Asks which parameters the plugin accepts. */
  async parameters(files: PluginFiles, signal?: AbortSignal): Promise<ParameterAnnouncement[]> {
    return (await this.#send(getParameters, files, signal)).parameterAnnouncements ?? [];
  }

  /** Closes the connection. */
  close(): void {
    this.#client.close();
  }

  #ask(signal: AbortSignal | undefined): Promise<PluginConfiguration> {
    const { path, request, response } = checkConfiguration;
    return answered(signal, (callback) =>
      this.#client.makeUnaryRequest(path, request.encode, response.decode, {}, callback),
    );
  }

  async #send<T>(
    method: PluginMethod<PluginRequest, T>,
    files: PluginFiles,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const { path, request, response } = method;
    const done = new AbortController();
    let sending: Promise<void> | undefined;
    try {
      return await answered(signal, (callback) => {
        const { encode } = request;
        const call = this.#client.makeClientStreamRequest(
          path,
          encode,
          response.decode,
          new Metadata(),
          callback,
        );
        // The server may answer before it has all files.
        sending = sendAll(call, files, done.signal).catch(() => call.cancel());
        return call;
      });
    } finally {
      done.abort();
      await sending;
    }
  }
}

async function sendAll(
  call: ClientWritableStream<PluginRequest>,
  files: PluginFiles,
  signal: AbortSignal,
): Promise<void> {
  for await (const message of files.messages()) {
    if (signal.aborted) return;
    if (!call.write(message)) await once(call, 'drain', { signal });
  }
  call.end();
}

/** Waits for the answer to a call, which is canceled on abort. */
function answered<T>(
  signal: AbortSignal | undefined,
  start: (callback: (error: ServiceError | null, value?: T) => void) => { cancel(): void },
): Promise<T> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => call.cancel();
    const call = start((error, value) => {
      signal?.removeEventListener('abort', onAbort);
      if (value !== undefined && !error) resolve(value);
      else reject(callError(error?.code ?? 2, error?.details ?? 'no answer'));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
      reject(new ArgoError('UNAVAILABLE', `dial unix ${socketPath}: connect: ${reason}`));
    });
  });
}
