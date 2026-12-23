/** Reads which backends the proxy extensions have: `extension.config` and `extension.config.<name>` of `argocd-cm`. */
import { ArgoError, wrapError } from '../../errors.ts';
import { parseDuration } from '../../gotemplate/time.ts';
import { parseUrl, UrlError } from '../../gotemplate/url.ts';
import { isObject, type JsonObject, own } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import type { Data } from '../../settings/objects.ts';
import { replaceSecretReferences } from '../../settings/secret-references.ts';
import { parseYaml } from '../../yaml/index.ts';

/** A program that answers the requests for an extension. */
export interface ServiceConfig {
  /** `http`, `https`, or something else that cannot be reached. */
  readonly scheme: string;
  /** Name or address, with the port if the configuration has one. */
  readonly host: string;
  /** The applications whose requests go here when an extension has several services. */
  readonly cluster?: { readonly name: string; readonly server: string };
  /** Sent with every request. The values may be secret. */
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

/** How the connections to the services of an extension are used. */
export interface ConnectionLimits {
  readonly connectionTimeoutMs: number;
  /** Pause between probes that find lost connections. */
  readonly keepAliveMs: number;
  /** An unused connection is closed after this time; 0 for never. */
  readonly idleConnectionTimeoutMs: number;
  readonly maxIdleConnections: number;
}

/** One extension. */
export interface ExtensionConfig {
  readonly name: string;
  readonly limits: ConnectionLimits;
  /** At least one. */
  readonly services: readonly ServiceConfig[];
}

const DEFAULTS: ConnectionLimits = {
  connectionTimeoutMs: 2000,
  keepAliveMs: 15_000,
  idleConnectionTimeoutMs: 60_000,
  maxIdleConnections: 30,
};

/** The longest time that timers of Node can wait. */
const MAX_MS = 2 ** 31 - 1;

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

/**
 * Reads all extensions with their secrets in place. `config` has `extension.config` under the key `''` and the others
 * under their names. Throws CONFIG_INVALID when one of them is wrong; the message has no secrets.
 */
export function readExtensions(
  config: ReadonlyMap<string, string>,
  secrets: Data,
  logger: Logger,
): ExtensionConfig[] {
  const extensions = [...config].flatMap(([name, yaml]) => {
    const fields = replaceSecretReferences(objectIn(yaml), secrets, logger);
    // Without a name of its own, a text describes several extensions.
    if (name !== '') return [extensionOf(name, fields, logger)];
    return listOf(fields, 'extensions').map((item) =>
      extensionOf(textOf(item, 'name'), objectOf(item, 'backend'), logger),
    );
  });
  const names = new Set<string>();
  for (const { name } of extensions) {
    if (names.has(name)) throw invalid(`duplicated extension found in the configs for "${name}"`);
    names.add(name);
  }
  return extensions;
}

function objectIn(yaml: string): JsonObject {
  let value: unknown;
  try {
    value = parseYaml(yaml) ?? {};
  } catch (error) {
    throw wrapError('invalid extension config', error);
  }
  if (!isObject(value)) throw invalid('invalid extension config: it is not a map');
  return value;
}

function objectOf(object: JsonObject, key: string): JsonObject {
  const value = own(object, key) ?? {};
  if (!isObject(value)) throw invalid(`invalid extension config: ${key} is not a map`);
  return value;
}

function listOf(object: JsonObject, key: string): JsonObject[] {
  const value = own(object, key) ?? [];
  if (!Array.isArray(value)) throw invalid(`invalid extension config: ${key} is not a list`);
  return value.map((item: unknown) => {
    if (!isObject(item)) throw invalid(`invalid extension config: ${key} has an item that is not a map`);
    return item;
  });
}

/** Numbers and the like are taken as they are written, since YAML has no quotes around them. */
function textOf(object: JsonObject, key: string): string {
  const value = own(object, key) ?? '';
  if (typeof value === 'object') throw invalid(`invalid extension config: ${key} is not a text`);
  return String(value);
}

function extensionOf(name: string, backend: JsonObject, logger: Logger): ExtensionConfig {
  if (name === '') throw invalid('extensions.name must be configured');
  if (!/^[A-Za-z0-9\-_]+$/.test(name))
    throw invalid(
      'invalid extensions.name: only alphanumeric characters, hyphens, and underscores are allowed',
    );
  const services = listOf(backend, 'services').map((service) => serviceOf(name, service));
  if (services.length === 0) throw invalid(`no backend service configured for extension ${name}`);
  if (services.length > 1 && services.some(({ cluster }) => cluster === undefined))
    throw invalid(
      'extensions.backend.services.cluster must be configured when defining more than one service per extension',
    );
  return { name, limits: limitsOf(name, backend, logger), services };
}

function serviceOf(extension: string, service: JsonObject): ServiceConfig {
  const url = textOf(service, 'url');
  if (url === '') throw invalid('extensions.backend.services.url must be configured');
  const cluster = clusterOf(service);
  const headers = listOf(service, 'headers').map((header) => ({
    name: textOf(header, 'name'),
    value: textOf(header, 'value'),
  }));
  for (const key of ['name', 'value'] as const)
    if (headers.some((header) => header[key] === ''))
      throw invalid(`header.${key} must be defined when providing service headers in the configuration`);
  return { ...addressOf(extension, url), headers, ...(cluster && { cluster }) };
}

function clusterOf(service: JsonObject): ServiceConfig['cluster'] {
  if ((own(service, 'cluster') ?? null) === null) return undefined;
  const cluster = objectOf(service, 'cluster');
  const [name, server] = [textOf(cluster, 'name'), textOf(cluster, 'server')];
  if (name === '' && server === '')
    throw invalid(
      'cluster.name or cluster.server must be defined when cluster is provided in the configuration',
    );
  return { name, server };
}

/** Only scheme and host of the URL count, as in the original: the path is that of the request. */
function addressOf(extension: string, text: string): Pick<ServiceConfig, 'scheme' | 'host'> {
  try {
    const { scheme, host } = parseUrl(text);
    return { scheme, host };
  } catch (error) {
    if (!(error instanceof UrlError)) throw error;
    // Without the reason, which quotes the URL: it may come from a secret.
    throw invalid(`failed to parse proxy URL of extension ${extension}`);
  }
}

/**
 * The limits stand beside the services, as the documentation says. The original looks for them in a field `proxyconfig`
 * and does not find them, so that values which nobody can read must not make a configuration invalid.
 */
function limitsOf(name: string, backend: JsonObject, logger: Logger): ConnectionLimits {
  const read = (key: string, fallback: number, parse: (value: unknown) => number | undefined): number => {
    const value = own(backend, key) ?? 0;
    const parsed = parse(value);
    if (parsed === undefined) logger.warn(`invalid ${key} of extension ${name}: the default is used`);
    return Math.min(Math.max(parsed || fallback, 0), MAX_MS);
  };
  return {
    connectionTimeoutMs: read('connectionTimeout', DEFAULTS.connectionTimeoutMs, milliseconds),
    keepAliveMs: read('keepAlive', DEFAULTS.keepAliveMs, milliseconds),
    idleConnectionTimeoutMs: read('idleConnectionTimeout', DEFAULTS.idleConnectionTimeoutMs, milliseconds),
    maxIdleConnections: read('maxIdleConnections', DEFAULTS.maxIdleConnections, (value) =>
      Number.isInteger(value) ? Number(value) : undefined,
    ),
  };
}

/** A duration such as `2s`; a number stands for nanoseconds. */
function milliseconds(value: unknown): number | undefined {
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value) / 1e6;
  if (typeof value !== 'string') return undefined;
  try {
    return Number(parseDuration(value)) / 1e6;
  } catch {
    return undefined;
  }
}
