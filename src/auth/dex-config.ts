/** The configuration file for the bundled Dex, made from `dex.config` and the settings of the server. */
import { ArgoError, errorMessage } from '../errors.ts';
import type { Environment } from '../git/env.ts';
import { getObject, isObject, type JsonObject, own } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { escapeDollarSigns, replaceSecretReferences } from '../settings/secret-references.ts';
import {
  DEX_CLI_CLIENT_ID,
  DEX_CLIENT_ID,
  parseDexConfig,
  type ServerSettings,
} from '../settings/server-settings.ts';
import { stringifyYaml } from '../yaml/index.ts';

/** Options of {@link generateDexConfig}. */
export interface DexConfigOptions {
  /** Dex only accepts connections without TLS. */
  readonly disableTls: boolean;
  /** `ARGOCD_LOG_LEVEL`, `ARGOCD_LOG_FORMAT` and `DEX_EXPAND_ENV`. */
  readonly env?: Environment;
  readonly logger?: Logger;
}

const malformed = (): ArgoError => new ArgoError('CONFIG_INVALID', 'malformed Dex configuration found');

/** The connectors that need to know where the provider sends users. */
const WITH_REDIRECT = new Set([
  'oidc',
  'saml',
  'microsoft',
  'linkedin',
  'gitlab',
  'github',
  'bitbucket-cloud',
  'openshift',
  'gitea',
  'google',
  'oauth',
]);

/** Returns the YAML for Dex, or `undefined` when it is not configured. Throws CONFIG_INVALID or INVALID_ARGUMENT. */
export function generateDexConfig(
  settings: ServerSettings,
  { disableTls, env = process.env, logger = silentLogger }: DexConfigOptions,
): string | undefined {
  if (!settings.isDexConfigured) return undefined;
  const redirectUrls = within('failed to infer redirect url from config', () => [settings.redirectUrl]);
  const config = within('failed to unmarshal dex.config from configmap', () =>
    parseDexConfig(settings.dexConfig),
  );
  redirectUrls.push(
    ...within('failed to infer additional redirect urls from config', () => settings.additionalRedirectUrls),
  );
  const configured = own(config, 'staticClients');
  const connectors = readConnectors(config, settings.dexRedirectUrl);
  const complete = replaceSecretReferences(
    {
      ...config,
      issuer: settings.issuerUrl,
      storage: storageOf(config),
      web: disableTls ? { http: '0.0.0.0:5556' } : webOf(config, logger),
      logger: loggerOf(config, env),
      grpc: { addr: '0.0.0.0:5557' },
      telemetry: { http: '0.0.0.0:5558' },
      oauth2: oauth2Of(config),
      staticClients: [
        ...staticClients(redirectUrls, settings.dexOAuth2ClientSecret),
        ...(Array.isArray(configured) ? configured : []),
      ],
      connectors,
    },
    settings.secrets,
    logger,
  );
  if (!shouldEscape(env)) return stringifyYaml(complete);
  return stringifyYaml({
    ...complete,
    connectors: (Array.isArray(complete.connectors) ? complete.connectors : []).map((connector) => {
      const inner = getObject(connector, 'config');
      if (!isObject(connector) || inner === undefined) return connector;
      return { ...connector, config: escapeDollarSigns(inner, settings.secrets) };
    }),
  });
}

function within<T>(context: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new ArgoError('CONFIG_INVALID', `${context}: ${errorMessage(error)}`, { cause: error });
  }
}

/** Dex replaces `$` in its file by environment variables, unless it is told not to. */
const shouldEscape = ({ DEX_EXPAND_ENV: value = '' }: Environment): boolean =>
  !['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value);

/** Sessions of Dex are short, so memory is good enough by default. */
function storageOf(config: JsonObject): JsonObject {
  const storage = getObject(config, 'storage') ?? {};
  const type = own(storage, 'type');
  if (typeof type !== 'string' || type === '') return { type: 'memory' };
  const inner = getObject(storage, 'config');
  return { type, ...(inner && { config: inner }) };
}

function webOf(config: JsonObject, logger: Logger): JsonObject {
  const web = getObject(config, 'web') ?? {};
  const minVersion = own(web, 'tlsMinVersion');
  return {
    https: '0.0.0.0:5556',
    tlsCert: '/tmp/tls.crt',
    tlsKey: '/tmp/tls.key',
    ...(minVersion !== undefined && minVersion !== '' && { tlsMinVersion: minVersion }),
    ...listOf(web, 'tlsCiphers', 'ciphers', logger),
    ...listOf(web, 'tlsCurvePreferences', 'curve preferences', logger),
  };
}

function listOf(web: JsonObject, key: string, name: string, logger: Logger): JsonObject {
  const list = own(web, key);
  if (list === undefined) return {};
  if (Array.isArray(list)) return list.length > 0 ? { [key]: list } : {};
  logger.warn(`Invalid '${key}' value, expected a list, using default ${name}`);
  return {};
}

function loggerOf(config: JsonObject, env: Environment): JsonObject {
  const level = dexLogLevel(env.ARGOCD_LOG_LEVEL ?? '');
  return { level, format: env.ARGOCD_LOG_FORMAT ?? '', ...getObject(config, 'logger') };
}

/** Dex knows other names than Argo CD. One that nobody knows is left to Dex. */
function dexLogLevel(level: string): string {
  switch (level.toLowerCase()) {
    case 'trace':
    case 'debug':
      return 'DEBUG';
    case 'info':
      return 'INFO';
    case 'warn':
    case 'warning':
      return 'WARN';
    case 'error':
    case 'fatal':
    case 'panic':
      return 'ERROR';
    default:
      return level;
  }
}

function oauth2Of(config: JsonObject): JsonObject {
  const oauth2 = getObject(config, 'oauth2') ?? {};
  return typeof own(oauth2, 'skipApprovalScreen') === 'boolean'
    ? oauth2
    : { ...oauth2, skipApprovalScreen: true };
}

const staticClients = (redirectUrls: readonly string[], secret: string): JsonObject[] => [
  { id: DEX_CLIENT_ID, name: 'Argo CD', secret, redirectURIs: [...redirectUrls] },
  {
    id: DEX_CLI_CLIENT_ID,
    name: 'Argo CD CLI',
    public: true,
    redirectURIs: ['http://localhost', 'http://localhost:8085/auth/callback'],
  },
  {
    id: 'argo-cd-pkce',
    name: 'Argo CD PKCE',
    redirectURIs: ['http://localhost:4000/auth/callback'],
    public: true,
  },
];

function readConnectors(config: JsonObject, redirectUrl: string): unknown[] {
  const connectors = own(config, 'connectors');
  if (!Array.isArray(connectors)) throw malformed();
  return connectors.map((connector) => {
    const type = isObject(connector) ? own(connector, 'type') : undefined;
    if (typeof type !== 'string') throw malformed();
    if (!WITH_REDIRECT.has(type)) return connector;
    const inner = getObject(connector, 'config');
    if (inner === undefined) throw malformed();
    return { ...connector, config: { ...inner, redirectURI: redirectUrl } };
  });
}
