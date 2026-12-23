/** The setting `oidc.config`: login with an OpenID Connect provider. */
import { ArgoError, errorMessage } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { hostname, type Url } from '../gotemplate/url.ts';
import type { Logger } from '../log.ts';
import {
  anything,
  decodeValue,
  decodeYaml,
  flag,
  list,
  mapOf,
  type Read,
  strictText,
  struct,
  text,
} from './go-decode.ts';
import type { Data } from './objects.ts';
import { replaceSecretReferences } from './secret-references.ts';
import { parseSettingUrl, validateExternalUrl } from './urls.ts';

// Only `allowedAudiences` may have numbers instead of texts: the YAML decoder does not find the other fields.
const CLAIM = struct('oidc.Claim', { essential: flag, value: strictText, values: list(strictText) });

const OIDC_CONFIG = struct('settings.oidcConfig', {
  name: strictText,
  issuer: strictText,
  clientID: strictText,
  clientSecret: strictText,
  cliClientID: strictText,
  enableUserInfoGroups: flag,
  userInfoBaseURL: strictText,
  userInfoPath: strictText,
  userInfoCacheExpiration: strictText,
  requestedScopes: list(strictText),
  requestedIDTokenClaims: mapOf(CLAIM),
  logoutURL: strictText,
  rootCA: strictText,
  enablePKCEAuthentication: flag,
  domainHint: strictText,
  azure: struct('settings.AzureOIDCConfig', {
    useWorkloadIdentity: flag,
    enableUserGroupOverageClaim: flag,
    graphApiEndpoint: strictText,
    userGroupOverageClaimCacheExpiration: strictText,
  }),
  refreshTokenThreshold: strictText,
  allowedAudiences: list(text),
  skipAudienceCheckWhenTokenHasNoAudience: flag,
});

/** The settings of the provider, named as in the ConfigMap. Only those that are set are there. */
export type OidcConfig = Read<typeof OIDC_CONFIG>;

/** One claim that a provider is asked for. */
export type RequestedClaim = Read<typeof CLAIM>;

/** Reads `oidc.config` with its secrets filled in; `undefined` when it is empty or broken. */
export function parseOidcConfig(yaml: string, secrets: Data, logger: Logger): OidcConfig | undefined {
  if (yaml === '') return undefined;
  try {
    return resolve(yaml, secrets, logger);
  } catch (error) {
    logger.warn(`invalid oidc config: ${errorMessage(error)}`);
    return undefined;
  }
}

function resolve(yaml: string, secrets: Data, logger: Logger): OidcConfig {
  const fields = Object.fromEntries(decodeYaml(yaml, mapOf(anything)) ?? []);
  return decodeValue(replaceSecretReferences(fields, secrets, logger), OIDC_CONFIG) ?? {};
}

/** Checks `oidc.config` without looking up secrets. Throws CONFIG_INVALID or INVALID_ARGUMENT. */
export const validateOidcConfig = (yaml: string): void => validate(decodeYaml(yaml, OIDC_CONFIG) ?? {});

function validate(config: OidcConfig): void {
  validateExternalUrl(config.issuer ?? '');
  validateExternalUrl(config.userInfoBaseURL ?? '');
  const endpoint = config.azure?.graphApiEndpoint ?? '';
  if (endpoint !== '') validateGraphApiEndpoint(endpoint);
}

/** Checks `oidc.config` with its secrets filled in. The error does not say more: it could show secrets. */
export function validateOidcConfigWithSecrets(yaml: string, secrets: Data, logger: Logger): void {
  const config = decodeYaml(yaml, mapOf(anything));
  try {
    if (config) validate(resolve(yaml, secrets, logger));
  } catch {
    throw new ArgoError('CONFIG_INVALID', 'invalid OIDC config');
  }
}

const DEFAULT_GRAPH_API_ENDPOINT = 'https://graph.microsoft.com/v1.0';
/** The public cloud, those of the US government and Germany, and China. */
const GRAPH_API_HOSTS = [
  'graph.microsoft.com',
  'graph.microsoft.us',
  'graph.microsoft.de',
  'microsoftgraph.chinacloudapi.cn',
];

/** Throws INVALID_ARGUMENT unless the URL belongs to Microsoft: it is sent access tokens. */
function validateGraphApiEndpoint(endpoint: string): void {
  const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
  let url: Url;
  try {
    url = parseSettingUrl(endpoint);
  } catch (error) {
    throw invalid(`invalid graphApiEndpoint URL ${quote(endpoint)}: ${errorMessage(error)}`);
  }
  if (url.scheme !== 'https') throw invalid(`graphApiEndpoint ${quote(endpoint)} must use https`);
  if (!GRAPH_API_HOSTS.includes(hostname(url.host)))
    throw invalid(`graphApiEndpoint ${quote(endpoint)} hostname is not a known Microsoft Graph API host`);
}

/** Where to ask for the groups of a user; empty when that is not possible. */
export function graphApiEndpointOf(config: OidcConfig | undefined, logger: Logger): string {
  if (config?.azure === undefined) return '';
  const endpoint = config.azure.graphApiEndpoint || DEFAULT_GRAPH_API_ENDPOINT;
  try {
    validateGraphApiEndpoint(endpoint);
    return endpoint;
  } catch (error) {
    logger.warn(`Invalid graphApiEndpoint, Azure groups overage feature disabled: ${errorMessage(error)}`);
    return '';
  }
}
