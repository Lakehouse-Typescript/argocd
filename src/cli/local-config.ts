/** The local configuration file with the servers, tokens and contexts, which the original program can use, too. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Environment } from '../env.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { pathError, writePrivateFile } from '../files.ts';
import { isObject, type JsonObject, withoutEmpty } from '../json/index.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';

/** How to reach a server. The names are those of the file. */
export interface ServerEntry {
  /** `host:port`, or a name such as `kubernetes` for `--core`. */
  server: string;
  insecure?: boolean;
  'grpc-web'?: boolean;
  'grpc-web-root-path': string;
  'certificate-authority-data'?: string;
  'client-certificate'?: string;
  'client-certificate-key'?: string;
  'client-certificate-data'?: string;
  'client-certificate-key-data'?: string;
  'plain-text'?: boolean;
  /** Talk to Kubernetes without an API server. */
  core?: boolean;
}

/** Who logs in. Never print the tokens. */
export interface UserEntry {
  name: string;
  'auth-token'?: string;
  'refresh-token'?: string;
}

/** A server together with a user. */
export interface ContextEntry {
  name: string;
  server: string;
  user: string;
}

/** A context with what it refers to. */
export interface ResolvedContext {
  readonly name: string;
  readonly server: ServerEntry;
  readonly user: UserEntry;
}

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

const SERVER_TEXTS = [
  'certificate-authority-data',
  'client-certificate',
  'client-certificate-key',
  'client-certificate-data',
  'client-certificate-key-data',
] as const;
const SERVER_SWITCHES = ['insecure', 'grpc-web', 'plain-text', 'core'] as const;

/** The content of the file. */
export class LocalConfig {
  currentContext = '';
  readonly contexts: ContextEntry[] = [];
  readonly servers: ServerEntry[] = [];
  readonly users: UserEntry[] = [];
  promptsEnabled = false;

  /** Reads the text of a file. */
  static parse(text: string): LocalConfig {
    const config = new LocalConfig();
    const document = parseYaml(text);
    if (document === null || document === undefined) return config;
    // In the order of the names, so that the first of several mistakes is the same as in the original.
    const root = new Fields(document, '', 'LocalConfig');
    for (const item of root.list('contexts', 'ContextRef'))
      config.contexts.push({ name: item.text('name'), server: item.text('server'), user: item.text('user') });
    config.currentContext = root.text('current-context');
    config.promptsEnabled = root.bool('prompts-enabled');
    for (const item of root.list('servers', 'Server')) config.servers.push(readServer(item));
    for (const item of root.list('users', 'User'))
      config.users.push({
        'auth-token': item.text('auth-token'),
        name: item.text('name'),
        'refresh-token': item.text('refresh-token'),
      });
    return config;
  }

  toString(): string {
    return stringifyYaml({
      'current-context': this.currentContext,
      contexts: orNull(this.contexts),
      servers: orNull(
        this.servers.map((server) => ({
          ...withoutEmpty(server),
          server: server.server,
          'grpc-web-root-path': server['grpc-web-root-path'],
        })),
      ),
      users: orNull(this.users.map((user) => ({ ...withoutEmpty(user), name: user.name }))),
      'prompts-enabled': this.promptsEnabled,
    });
  }

  /** The context with that name, or the current one. Throws when something of it is missing. */
  resolve(name = ''): ResolvedContext {
    const wanted = name || this.currentContext;
    if (wanted === '') throw invalid('local config: current-context unset');
    const context = this.contexts.find((item) => item.name === wanted);
    if (context === undefined) throw invalid(`Context '${wanted}' undefined`);
    const server = this.server(context.server);
    if (server === undefined) throw invalid(`Server '${context.server}' undefined`);
    const user = this.users.find((item) => item.name === context.user);
    if (user === undefined) throw invalid(`User '${context.user}' undefined`);
    return { name: context.name, server, user };
  }

  server(address: string): ServerEntry | undefined {
    return this.servers.find((item) => item.server === address);
  }

  /** Throws when the current context does not exist. */
  validate(): void {
    if (this.currentContext === '') return;
    try {
      this.resolve();
    } catch (error) {
      throw invalid(`local config invalid: ${errorMessage(error)}`);
    }
  }

  setServer(server: ServerEntry): void {
    replaceOrAdd(this.servers, server, (item) => item.server === server.server);
  }

  setUser(user: UserEntry): void {
    replaceOrAdd(this.users, user, (item) => item.name === user.name);
  }

  setContext(context: ContextEntry): void {
    replaceOrAdd(this.contexts, context, (item) => item.name === context.name);
  }

  /** Removes a context with its server and user. False when there is none with that name. */
  removeContext(name: string): boolean {
    const context = this.contexts.find((item) => item.name === name);
    if (context === undefined) return false;
    remove(this.contexts, (item) => item === context);
    remove(this.users, (item) => item.name === name);
    remove(this.servers, (item) => item.server === context.server);
    return true;
  }

  /** Forgets the tokens of a user. False when there is no such user. */
  removeToken(name: string): boolean {
    const user = this.users.find((item) => item.name === name);
    if (user === undefined) return false;
    user['auth-token'] = '';
    user['refresh-token'] = '';
    return true;
  }
}

/** Go writes `null` for a list that was never filled. */
const orNull = <T>(items: readonly T[]): readonly T[] | null => (items.length === 0 ? null : items);

/** The fields of an object in the file. Like in Go, `null` counts as missing, and another type is an error. */
class Fields {
  readonly #object: JsonObject;
  readonly #path: string;

  constructor(value: unknown, path: string, type: string) {
    if (value !== null && !isObject(value))
      throw wrongType(value, path === '' ? 'Go value' : path, `localconfig.${type}`);
    this.#object = value ?? {};
    this.#path = path;
  }

  text(name: string): string {
    const value = this.#object[name] ?? '';
    if (typeof value !== 'string') throw this.#wrongField(name, 'string');
    return value;
  }

  bool(name: string): boolean {
    const value = this.#object[name] ?? false;
    if (typeof value !== 'boolean') throw this.#wrongField(name, 'bool');
    return value;
  }

  list(name: string, type: string): Fields[] {
    const value = this.#object[name] ?? [];
    if (!Array.isArray(value)) throw this.#wrongField(name, `[]localconfig.${type}`);
    return value.map((item, index) => new Fields(item, `${this.#path}.${name}.${index}`, type));
  }

  #wrongField(name: string, type: string): ArgoError {
    return wrongType(this.#object[name], `Go struct field ${this.#path}.${name}`, type);
  }
}

function wrongType(value: unknown, place: string, type: string): ArgoError {
  const kind = Array.isArray(value) ? 'array' : typeof value;
  const name = { boolean: 'bool', bigint: 'number' }[String(kind)] ?? kind;
  return invalid(`json: cannot unmarshal ${name} into ${place} of type ${type}`);
}

function readServer(item: Fields): ServerEntry {
  return {
    ...Object.fromEntries(SERVER_TEXTS.map((name) => [name, item.text(name)])),
    ...Object.fromEntries(SERVER_SWITCHES.map((name) => [name, item.bool(name)])),
    'grpc-web-root-path': item.text('grpc-web-root-path'),
    server: item.text('server'),
  };
}

function replaceOrAdd<T>(items: T[], item: T, matches: (other: T) => boolean): void {
  const index = items.findIndex(matches);
  if (index < 0) items.push(item);
  else items[index] = item;
}

function remove<T>(items: T[], matches: (item: T) => boolean): void {
  const index = items.findIndex(matches);
  if (index >= 0) items.splice(index, 1);
}

/** The directory of the configuration: `ARGOCD_CONFIG_DIR`, `~/.argocd` of old versions, or `~/.config/argocd`. */
export function configDirectory(env: Environment): string {
  if (env['ARGOCD_CONFIG_DIR']) return env['ARGOCD_CONFIG_DIR'];
  const home = env['HOME'];
  if (!home) throw invalid('$HOME is not defined');
  const old = join(home, '.argocd');
  if (existsSync(old)) return old;
  return join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'argocd');
}

/**
 * Reads the file; `undefined` when there is none. Throws when others may read it, or when its current context does not
 * exist.
 */
export function readLocalConfig(path: string): LocalConfig | undefined {
  if (!existsSync(path)) return undefined;
  const mode = statSync(path).mode & 0o777;
  if (process.platform !== 'win32' && mode !== 0o600 && mode !== 0o400)
    throw invalid(
      `config file has incorrect permission flags ${modeText(mode)}, change the file permission either to 0400 or 0600`,
    );
  const config = parseFile(path);
  config.validate();
  return config;
}

function parseFile(path: string): LocalConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw invalid(`failed to parse config file: ${pathError('open', path, error).message}`);
  }
  try {
    return LocalConfig.parse(text);
  } catch (error) {
    throw invalid(`failed to parse config file: ${errorMessage(error)}`);
  }
}

/** The mode of a file as `ls` shows it. */
const modeText = (mode: number): string =>
  `-${[...'rwxrwxrwx'].map((letter, index) => (mode & (0o400 >> index) ? letter : '-')).join('')}`;

/** Writes the file, which only its owner may read. */
export async function writeLocalConfig(config: LocalConfig, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writePrivateFile(path, String(config));
}

/** Deletes the file. */
export const deleteLocalConfig = (path: string): Promise<void> => rm(path);

/** Whether the user wants to be asked before changes. A file that cannot be read counts as no. */
export function promptsEnabled(path: string): boolean {
  try {
    return readLocalConfig(path)?.promptsEnabled ?? false;
  } catch {
    return false;
  }
}
