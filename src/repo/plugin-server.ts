/** Runs a config management plugin: receives source files, and calls the commands of the plugin in them. */

import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RE2JS } from 're2js';
import type { Command } from '../api/types.ts';
import type { Environment } from '../env.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { fileErrorText, lstatIfExists } from '../files.ts';
import { runCommand } from '../git/exec.ts';
import { matchPath } from '../glob/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { stringifyJson } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { ServerCall } from '../rpc/call.ts';
import { Dispatcher, type ServiceImplementations } from '../rpc/dispatch.ts';
import { HealthService } from '../rpc/health.ts';
import { logCalls } from '../rpc/interceptors.ts';
import type { AppStreamRequest, ManifestRequestMetadata } from '../rpc/messages.ts';
import { reflectionMethods } from '../rpc/reflection.ts';
import { RpcServer } from '../rpc/server.ts';
import type { ConfigManagementPluginService } from '../rpc/services.ts';
import { RpcError, Status } from '../rpc/status.ts';
import { SERVER_VERSION } from '../version.ts';
import { isInside, resolveDirectory, walk } from './files.ts';
import { parseUserJson } from './json-text.ts';
import { readManifests } from './manifests.ts';
import type { PluginMatch } from './plugin-client.ts';
import { isDiscoveryConfigured, type PluginConfig, readAnnouncements } from './plugin-config.ts';
import { maxMessageSize, PLUGIN_SERVICE, pluginSocketsFromEnv } from './plugin-protocol.ts';
import { receiveArchive } from './stream.ts';
import { commandLine } from './tools.ts';
import type { ParameterAnnouncement } from './types.ts';

/** Commands end this long before the client gives up, so that it still gets a useful error. */
const TIMEOUT_BUFFER_MS = 100;
/** Time that a command has to clean up after an abort. */
const GRACE_MS = 5000;
/** Longest time that a timer of Node can wait: 24.8 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Options of {@link PluginServer.start}. */
export interface PluginServerOptions {
  config: PluginConfig;
  /** Directory for the socket; `ARGOCD_PLUGINSOCKFILEPATH` or the original's default when left out. */
  socketDirectory?: string;
  /** Directory for source files, which is emptied at start; below `ARGOCD_CMP_WORKDIR` when left out. */
  workDirectory?: string;
  /** Environment of the commands; that of this process when left out. */
  env?: Environment;
  /** More gRPC services on the same socket. */
  services?: ServiceImplementations;
  logger?: Logger;
}

/** The files of one request and what to do with them. */
interface Job {
  root: string;
  metadata: ManifestRequestMetadata;
  signal: AbortSignal;
}

/** Offers a plugin to repo servers on a Unix socket. */
export class PluginServer {
  /** Where the server listens. */
  readonly socketPath: string;
  readonly #config: PluginConfig;
  readonly #workDirectory: string;
  readonly #env: Environment;
  readonly #logger: Logger;
  readonly #server: RpcServer;

  private constructor(options: PluginServerOptions) {
    const { config, env = process.env, logger = silentLogger } = options;
    const { version } = config.spec;
    const name = `${config.metadata.name}${version ? `-${version}` : ''}`;
    if (name.includes('/')) throw new ArgoError('CONFIG_INVALID', `invalid plugin name ${quote(name)}`);
    this.socketPath = join(options.socketDirectory ?? pluginSocketsFromEnv(env), `${name}.sock`);
    this.#config = config;
    this.#workDirectory = options.workDirectory ?? join(env['ARGOCD_CMP_WORKDIR'] || tmpdir(), '_cmp_server');
    this.#env = env;
    this.#logger = logger;
    const dispatcher: Dispatcher = new Dispatcher({
      services: { ...options.services, [PLUGIN_SERVICE]: this.#service() },
      methods: [...new HealthService().methods, ...reflectionMethods(() => dispatcher.serviceNames)],
      interceptors: [logCalls(logger)],
      logger,
    });
    this.#server = new RpcServer({ dispatcher, maxMessageSize: maxMessageSize(env), logger });
  }

  /** Starts to listen. */
  static async start(options: PluginServerOptions): Promise<PluginServer> {
    const server = new PluginServer(options);
    await server.#listen();
    return server;
  }

  async #listen(): Promise<void> {
    await rm(this.#workDirectory, { recursive: true, force: true });
    await mkdir(this.#workDirectory, { recursive: true, mode: 0o700 });
    await rm(this.socketPath, { force: true });
    await this.#server.listen({ path: this.socketPath }).catch((error: unknown) => {
      throw wrapError(`listen unix ${this.socketPath}`, error);
    });
    // The repo server can run as another user of the same group.
    await chmod(this.socketPath, 0o775);
    this.#logger.info(`argocd-cmp-server ${SERVER_VERSION} serving on ${this.socketPath}`);
  }

  #service(): ConfigManagementPluginService<[call: ServerCall]> {
    const { discover, provideGitCreds = false } = this.#config.spec;
    const configuration = { isDiscoveryConfigured: isDiscoveryConfigured(discover), provideGitCreds };
    return {
      checkPluginConfiguration: async () => configuration,
      generateManifest: this.#handler('generate manifest error receiving stream', async (job) => ({
        manifests: await wrapped('error generating manifests', this.#generate(job)),
      })),
      matchRepository: this.#handler('match repository error receiving stream', (job) =>
        wrapped('match repository error', this.#match(job)),
      ),
      getParametersAnnouncement: this.#handler(
        'parameters announcement error receiving stream',
        async (job) => ({
          parameterAnnouncements: await wrapped('get parameters announcement error', this.#parameters(job)),
        }),
      ),
    };
  }

  /** A handler that receives the files into a directory of their own and deletes them afterwards. */
  #handler<Response>(
    context: string,
    work: (job: Job) => Promise<Response>,
  ): (messages: AsyncIterable<AppStreamRequest>, call: ServerCall) => Promise<Response> {
    return async (messages, call) => {
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      call.signal.addEventListener('abort', abort, { once: true });
      if (call.signal.aborted) abort();
      const left = (call.deadline ?? Number.POSITIVE_INFINITY) - Date.now() - TIMEOUT_BUFFER_MS;
      const timer = left < MAX_TIMER_MS ? setTimeout(abort, Math.max(0, left)) : undefined;
      try {
        return await this.#withFiles(messages, context, controller.signal, work);
      } catch (error) {
        this.#logger.error(errorMessage(error));
        // The original does not tell apart what went wrong.
        throw new RpcError(Status.Unknown, errorMessage(error), { cause: error });
      } finally {
        clearTimeout(timer);
        call.signal.removeEventListener('abort', abort);
      }
    };
  }

  async #withFiles<T>(
    messages: AsyncIterable<AppStreamRequest>,
    context: string,
    signal: AbortSignal,
    work: (job: Job) => Promise<T>,
  ): Promise<T> {
    const root = await mkdtemp(join(this.#workDirectory, 'files-'));
    try {
      const keepMode = this.#config.spec.preserveFileMode === true;
      const metadata = await wrapped(context, receiveFiles(messages, root, keepMode, signal));
      return await work({ root, metadata, signal });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async #generate(job: Job): Promise<string[]> {
    const directory = appDirectoryOf(job);
    const { init, generate } = this.#config.spec;
    if (init?.command?.length) await this.#run(init, directory, job);
    const output = await this.#run(generate, directory, job);
    return readManifests(output).map((object) => stringifyJson(object));
  }

  async #match(job: Job): Promise<PluginMatch> {
    const { fileName, find } = this.#config.spec.discover ?? {};
    const directory = await resolveDirectory(job.root, job.metadata.appRelPath ?? '', this.#logger);
    if (fileName) {
      return { isSupported: await hasFile(directory, fileName), isDiscoveryEnabled: true };
    }
    if (find?.glob) {
      const isSupported = await hasMatch(directory, find.glob).catch((error: unknown) => {
        const pattern = quote(join(directory, find.glob ?? ''));
        const problem = `error finding glob match for pattern ${pattern}: ${fileErrorText(error)}`;
        throw new ArgoError('INVALID_ARGUMENT', problem, { cause: error });
      });
      return { isSupported, isDiscoveryEnabled: true };
    }
    if (!find?.command?.length) return { isSupported: false, isDiscoveryEnabled: false };
    const output = await wrapped('error running find command', this.#run(find, directory, job));
    return { isSupported: output !== '', isDiscoveryEnabled: true };
  }

  async #parameters(job: Job): Promise<ParameterAnnouncement[]> {
    const directory = appDirectoryOf(job);
    const { static: fixed = [], dynamic } = this.#config.spec.parameters ?? {};
    if (!dynamic?.command?.length) return fixed;
    const output = await wrapped(
      'error executing dynamic parameter output command',
      this.#run(dynamic, directory, job),
    );
    try {
      // The fixed ones are last because the last one with a name wins.
      return [...readAnnouncements(parseUserJson(output)), ...fixed];
    } catch (error) {
      const step = 'error unmarshaling dynamic parameter output into ParametersAnnouncementResponse';
      throw wrapError(step, error);
    }
  }

  async #run(command: Command, directory: string, { metadata, signal }: Job): Promise<string> {
    const [program = '', ...rest] = command.command ?? [];
    const args = [...rest, ...(command.args ?? [])];
    const own = (metadata.env ?? []).flatMap(({ name, value = '' }) => (name ? [[name, value]] : []));
    const output = await runCommand(program, args, {
      cwd: directory,
      env: { ...this.#env, ...Object.fromEntries(own) },
      displayArgs: commandLine(program, args),
      timeoutMs: 0,
      graceMs: GRACE_MS,
      logger: this.#logger,
      signal,
    });
    if (output === '') this.#logger.warn('Plugin command returned zero output');
    return output;
  }

  /** Stops the server. Commands that still run are stopped too. */
  async close(): Promise<void> {
    await this.#server.close(0);
    await rm(this.socketPath, { force: true });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

async function wrapped<T>(context: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw wrapError(context, error);
  }
}

async function receiveFiles(
  messages: AsyncIterable<AppStreamRequest>,
  root: string,
  keepMode: boolean,
  signal: AbortSignal,
): Promise<ManifestRequestMetadata> {
  const iterator = messages[Symbol.asyncIterator]();
  const first = await iterator.next();
  const metadata = first.done ? undefined : first.value.metadata;
  if (!metadata) throw new ArgoError('INVALID_ARGUMENT', 'error getting stream metadata: metadata is nil');
  const pieces = async function* (): AsyncGenerator<Uint8Array> {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      const { file } = next.value;
      if (!file) throw new ArgoError('INVALID_ARGUMENT', 'stream request file is nil');
      yield file.chunk ?? new Uint8Array();
    }
  };
  await receiveArchive(pieces(), root, {
    checksum: metadata.checksum ?? '',
    maxSize: Number.POSITIVE_INFINITY,
    maxExtractedSize: Number.POSITIVE_INFINITY,
    keepMode,
    describeMismatch: () => 'file checksum validation error',
    signal,
  });
  return metadata;
}

function appDirectoryOf({ root, metadata }: Job): string {
  const path = join(root, metadata.appRelPath ?? '');
  if (!isInside(path, root)) {
    throw new ArgoError('INVALID_ARGUMENT', 'illegal appPath: out of workDir bound');
  }
  return path;
}

/** True when a file matches a pattern of Go's `filepath.Glob`. */
async function hasFile(directory: string, pattern: string): Promise<boolean> {
  const [first = '', ...rest] = pattern.split('/').filter((part) => part !== '' && part !== '.');
  if (first === '') return true;
  const names = /[*?[\\]/.test(first)
    ? (await readdir(directory).catch(() => [])).filter((name) => matchPath(first, name))
    : [first];
  for (const name of names) {
    const path = join(directory, name);
    if (rest.length === 0 ? await lstatIfExists(path) : await hasFile(path, rest.join('/'))) return true;
  }
  return false;
}

/** True when a file or directory matches a pattern of the Go library `go-zglob`. */
async function hasMatch(directory: string, pattern: string): Promise<boolean> {
  const parts = join('/', pattern).slice(1).split('/');
  const fixed = parts.findIndex((part) => /[*{]/.test(part));
  if (fixed < 0) {
    await access(join(directory, pattern), constants.F_OK).catch(() => {
      throw new ArgoError('NOT_FOUND', 'file does not exist');
    });
    return true;
  }
  const start = join(directory, ...parts.slice(0, fixed));
  await access(start, constants.R_OK);
  const regex = RE2JS.compile(globRegex(parts.slice(fixed).join('/')));
  for await (const { relativePath } of walk(start)) if (regex.matches(relativePath)) return true;
  return false;
}

/** `**` followed by a slash stands for any number of directories, and `{a,b}` for alternatives. */
function globRegex(pattern: string): string {
  const literal = (text: string): string => text.replace(/[^A-Za-z0-9/\u0100-\u{10ffff}]/gu, '\\$&');
  return pattern.replace(
    /\\(.)|\*\*\/|\*|\[([^\]]+)\]|\{([^}]+)\}|./gsu,
    (part: string, escaped?: string, range?: string, choice?: string) => {
      if (escaped !== undefined) return literal(escaped);
      if (part === '**/') return '(?:.*/)?';
      if (part === '*') return '[^/]*';
      if (range !== undefined) return `[${range}]`;
      if (choice !== undefined) return `(?:${choice.split(',').map(literal).join('|')})`;
      return literal(part);
    },
  );
}
