/** The addresses of AWS services: those of a region, or others from the environment and the profile. */
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import type { AwsProfile } from './aws-profile.ts';

/** A service of AWS. */
export interface AwsService {
  /** The name in host names and signatures, for example `tagging`. */
  readonly name: string;
  /** The name in error messages and, in another notation, in settings: `Resource Groups Tagging API`. */
  readonly label: string;
}

/** Where the settings of an endpoint come from. */
export interface EndpointSettings {
  readonly env: Environment;
  readonly profile: AwsProfile;
  readonly region: string;
}

/** The parts of AWS that are separate from each other, with the domains of their services. */
const PARTITIONS: readonly (readonly [regions: RegExp, domain: string, dualStackDomain: string])[] = [
  [/^cn-\w+-\d+$/, 'amazonaws.com.cn', 'api.amazonwebservices.com.cn'],
  [/^eusc-de-\w+-\d+$/, 'amazonaws.eu', 'api.amazonwebservices.eu'],
  [/^us-iso-\w+-\d+$/, 'c2s.ic.gov', 'api.aws.ic.gov'],
  [/^us-isob-\w+-\d+$/, 'sc2s.sgov.gov', 'api.aws.scloud'],
  [/^eu-isoe-\w+-\d+$/, 'cloud.adc-e.uk', 'api.cloud-aws.adc-e.uk'],
  [/^us-isof-\w+-\d+$/, 'csp.hci.ic.gov', 'api.aws.hci.ic.gov'],
  [/^/, 'amazonaws.com', 'api.aws'],
];

/** Services whose usual endpoints in the regions of the US government already are FIPS endpoints. */
const FIPS_IN_GOV_CLOUD = ['sts', 'sqs'];

const invalid = (problem: string): ArgoError =>
  new ArgoError(
    'CONFIG_INVALID',
    `failed to resolve service endpoint, endpoint rule error, Invalid Configuration: ${problem}`,
  );

/** The URL of a service. */
export function awsEndpoint({ name, label }: AwsService, settings: EndpointSettings): URL {
  const { env, profile, region } = settings;
  // The region becomes part of a host name.
  if (region !== '' && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(region))
    throw new ArgoError('CONFIG_INVALID', `failed to bind endpoint params, invalid input region ${region}`);
  const isFips = isEnabled(env['AWS_USE_FIPS_ENDPOINT'] || profile.settings.get('use_fips_endpoint'));
  const isDualStack = isEnabled(
    env['AWS_USE_DUALSTACK_ENDPOINT'] || profile.settings.get('use_dualstack_endpoint'),
  );
  const custom = customEndpoint(label, settings);
  if (custom) {
    if (isFips) throw invalid('FIPS and custom endpoint are not supported');
    if (isDualStack) throw invalid('Dualstack and custom endpoint are not supported');
    if (!URL.canParse(custom)) throw invalid(`the endpoint of ${label} is not a URL`);
    return new URL(custom);
  }
  if (region === '') throw invalid('Missing Region');
  const [, domain = '', dualStackDomain = ''] = PARTITIONS.find(([regions]) => regions.test(region)) ?? [];
  const isUsual = region.startsWith('us-gov-') && !isDualStack && FIPS_IN_GOV_CLOUD.includes(name);
  const host = isFips && !isUsual ? `${name}-fips` : name;
  return new URL(`https://${host}.${region}.${isDualStack ? dualStackDomain : domain}/`);
}

function customEndpoint(label: string, { env, profile }: EndpointSettings): string | undefined {
  const { settings, services } = profile;
  const isIgnored =
    env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] || settings.get('ignore_configured_endpoint_urls');
  if (isEnabled(isIgnored)) return undefined;
  const id = label.replaceAll(' ', '_');
  const ofService = services?.get(id.toLowerCase());
  return (
    env[`AWS_ENDPOINT_URL_${id.toUpperCase()}`] ||
    env['AWS_ENDPOINT_URL'] ||
    (typeof ofService === 'object' ? ofService.get('endpoint_url') : undefined) ||
    settings.get('endpoint_url')
  );
}

const isEnabled = (setting: string | undefined): boolean => setting?.toLowerCase() === 'true';
