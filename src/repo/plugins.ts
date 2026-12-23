/** Finds the config management plugin for a source and generates manifests with it. */
import { join, resolve } from 'node:path';
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { fileErrorText } from '../files.ts';
import type { GitCredentials } from '../git/creds.ts';
import { quote } from '../gotemplate/strconv.ts';
import type { JsonObject } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { causeText, wrapCause } from '../settings/status-error.ts';
import { isInside } from './files.ts';
import { parseManifests } from './manifests.ts';
import { listSockets, PluginClient, packForPlugin } from './plugin-client.ts';

/** Where plugins are and what they get. */
export interface PluginContext {
  /** Directory with the sockets of the plugins. */
  socketDirectory: string;
  /** Patterns of files that plugins do not get. */
  excluded: readonly string[];
  logger: Logger;
  signal?: AbortSignal | undefined;
}

/** A source for a plugin. */
export interface PluginSource {
  appPath: string;
  root: string;
  /** Variables for the plugin as `NAME=value`. */
  env: readonly string[];
}

/**
 * Finds the plugin with this name, or without a name the first one that supports the source. Close the client after
 * use.
 */
export async function findPlugin(
  name: string,
  source: PluginSource,
  context: PluginContext,
): Promise<PluginClient> {
  let failure: unknown;
  const attempt = async (file: string): Promise<PluginClient | undefined> => {
    try {
      const client = await connectIfSupported(file, source, name !== '', context);
      failure = undefined;
      return client;
    } catch (error) {
      throwIfAborted(context.signal);
      context.logger.error(causeText(error));
      failure = error;
      return undefined;
    }
  };
  let problem: string;
  if (name !== '') {
    const client = await attempt(`${name}.sock`);
    if (client) return client;
    problem = `could not find cmp-server plugin with name ${quote(name)} supporting the given repository`;
  } else {
    const files = await listSockets(context.socketDirectory).catch((error: unknown) => {
      const text = `failed to list all plugins in dir: ${fileErrorText(error)}`;
      throw new ArgoError('MANIFEST_GENERATION_FAILED', text, { cause: error });
    });
    for (const file of files) {
      const client = await attempt(file);
      if (client) return client;
    }
    problem = 'could not find plugin supporting the given repository';
  }
  if (failure !== undefined) throw wrapCause(problem, failure);
  throw new ArgoError('MANIFEST_GENERATION_FAILED', problem);
}

async function connectIfSupported(
  file: string,
  source: PluginSource,
  isNamed: boolean,
  context: PluginContext,
): Promise<PluginClient | undefined> {
  const { socketDirectory, signal } = context;
  const directory = resolve(socketDirectory);
  const socket = join(directory, file);
  if (!isInside(socket, directory)) {
    const problem = `invalid socket file path, ${quote(file)} is outside plugin socket dir ${quote(socketDirectory)}`;
    throw new ArgoError('INVALID_ARGUMENT', problem);
  }
  const client = await withCause(
    `error dialing to cmp-server for plugin ${file}`,
    PluginClient.connect(socket),
  );
  try {
    const step = `error checking plugin configuration ${file}`;
    const { isDiscoveryConfigured } = await withCause(step, client.configuration(signal));
    // A plugin that cannot tell what it supports is used when an application asks for it.
    const isMatch = isDiscoveryConfigured
      ? await withCause(
          `error checking repository support for plugin ${file}`,
          matches(client, source, isNamed, context),
        )
      : isNamed;
    if (isMatch) return client;
    context.logger.debug(`Response from socket file ${file} does not support ${source.root}`);
  } catch (error) {
    client.close();
    throw error;
  }
  client.close();
  return undefined;
}

async function matches(
  client: PluginClient,
  source: PluginSource,
  isNamed: boolean,
  { excluded, signal }: PluginContext,
): Promise<boolean> {
  const { appPath, root, env } = source;
  const files = await withCause('error sending stream', packForPlugin(appPath, root, env, excluded, signal));
  try {
    const answer = await withCause('error receiving stream response', client.matches(files, signal));
    return answer.isSupported || (isNamed && !answer.isDiscoveryEnabled);
  } finally {
    await files.close();
  }
}

/** What {@link pluginManifests} needs besides the source. */
export interface PluginRun extends PluginContext {
  /** Name of the plugin; empty to use the first one that supports the source. */
  name: string;
  /** Directory with everything the plugin may read, the root of the repository or a part of it. */
  filesRoot: string;
  /** For plugins that want the credentials of the repository. */
  credentials?: GitCredentials | undefined;
  /** Called when the plugin has its own copy of the files, so that the repository can be used for something else. */
  onFilesPacked?: () => void;
}

/** Generates the manifests of a source with a plugin. */
export async function pluginManifests(source: PluginSource, run: PluginRun): Promise<JsonObject[]> {
  const { signal, credentials } = run;
  const client = await findPlugin(run.name, source, run);
  try {
    const step = 'error calling cmp-server checkPluginConfiguration';
    const { provideGitCreds } = await withCause(step, client.configuration(signal));
    const access = provideGitCreds ? await credentialVariables(credentials, signal) : undefined;
    try {
      const env = [...source.env, ...(access?.variables ?? [])];
      return parseOutput(await generate(client, { ...source, env }, run));
    } finally {
      await access?.close();
    }
  } finally {
    client.close();
  }
}

async function credentialVariables(
  credentials: GitCredentials | undefined,
  signal: AbortSignal | undefined,
): Promise<{ variables: string[]; close(): Promise<void> | void } | undefined> {
  if (!credentials) return undefined;
  const step = 'failed to retrieve git creds environment variables';
  const { variables, close } = await withCause(step, credentials.environment(signal));
  // Sidecars do not have the helper program of this process, but one of their own with this name.
  const own = 'GIT_ASKPASS' in variables ? { ...variables, GIT_ASKPASS: 'argocd' } : variables;
  return { variables: Object.entries(own).map(([name, value]) => `${name}=${value}`), close };
}

async function generate(client: PluginClient, source: PluginSource, run: PluginRun): Promise<string[]> {
  const { signal, excluded, filesRoot } = run;
  return withCause('error generating manifests in cmp', async () => {
    const packing = packForPlugin(source.appPath, filesRoot, source.env, excluded, signal);
    const files = await withCause('error sending file to cmp-server', packing);
    try {
      run.onFilesPacked?.();
      return await client.manifests(files, signal);
    } finally {
      await files.close();
    }
  });
}

function parseOutput(texts: readonly string[]): JsonObject[] {
  return texts.flatMap((text) => {
    const { objects, error } = parseManifests(text);
    if (error) throw wrapCause('failed to convert CMP manifests to unstructured objects', error);
    return objects;
  });
}

/** Waits for some work and puts the step before the text of its error; a status in it names its code. */
export async function withCause<T>(step: string, work: Promise<T> | (() => Promise<T>)): Promise<T> {
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch (error) {
    throw wrapCause(step, error);
  }
}
