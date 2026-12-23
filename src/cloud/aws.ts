/** The AWS identity and the settings of this process, found in the order of the AWS SDK for Go. */
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { type AwsService, awsEndpoint } from './aws-endpoint.ts';
import { type AwsProfile, readAwsProfile, usesSso } from './aws-profile.ts';
import { type AwsLogin, type AwsSurroundings, assumeRole, assumeRoleWithToken } from './aws-roles.ts';
import type { AwsCredentials } from './aws-signature.ts';
import {
  containerCredentials,
  containerUrl,
  instanceCredentials,
  processCredentials,
} from './aws-sources.ts';
import { ExpiringCache } from './cache.ts';
import { type CloudSend, inStep, sendCloudRequest } from './http.ts';

/** Options of {@link loadAwsConfig}. */
export interface AwsConfigOptions {
  readonly env: Environment;
  /** A profile that is used in any case, even if the environment has keys. */
  readonly profile?: string | undefined;
  /** By default the region of the environment or of the profile. */
  readonly region?: string | undefined;
  /** Instead of the credentials that the environment offers. */
  readonly credentials?: AwsCredentials | undefined;
  /** Sends the requests, for tests. */
  readonly send?: CloudSend;
  /** Ends all requests for credentials. */
  readonly signal: AbortSignal | undefined;
}

/** New keys are fetched this long before the old ones expire. */
const MARGIN_MS = 60_000;

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

/** Reads the settings from the environment and the profile files. Nothing is sent before credentials are needed. */
export async function loadAwsConfig(options: AwsConfigOptions): Promise<AwsConfig> {
  const { env, credentials, send = sendCloudRequest, signal } = options;
  const profile = await readAwsProfile(env, options.profile);
  const region =
    options.region || env['AWS_REGION'] || env['AWS_DEFAULT_REGION'] || profile.settings.get('region') || '';
  const surroundings = { env, profile, region, send, signal };
  const login = credentials ? async () => credentials : findLogin(surroundings, Boolean(options.profile));
  return new AwsConfig(surroundings, login);
}

/** Who calls AWS, and where. */
export class AwsConfig {
  readonly #surroundings: AwsSurroundings;
  readonly #login: AwsLogin;
  readonly #cache = new ExpiringCache<AwsCredentials>();

  constructor(surroundings: AwsSurroundings, login: AwsLogin) {
    this.#surroundings = surroundings;
    this.#login = login;
  }

  /** The region; empty when there is none in the settings. */
  get region(): string {
    return this.#surroundings.region;
  }

  /** The current keys, which are kept until shortly before they expire. */
  credentials(): Promise<AwsCredentials> {
    return inStep(
      'get identity: get credentials: failed to refresh cached credentials',
      this.#cache.get('', MARGIN_MS, this.#surroundings.signal, this.#login),
    );
  }

  /** The URL of a service. */
  endpoint(service: AwsService): URL {
    return awsEndpoint(service, this.#surroundings);
  }

  /** The same settings with the credentials of a role that the current identity may assume. */
  withRole(arn: string): AwsConfig {
    const login = (): Promise<AwsCredentials> =>
      assumeRole({ arn }, () => this.credentials(), this.#surroundings);
    return new AwsConfig(this.#surroundings, login);
  }
}

function findLogin(surroundings: AwsSurroundings, isProfileRequested: boolean): AwsLogin {
  const { env, profile } = surroundings;
  if (!isProfileRequested) {
    const keys = environmentKeys(env);
    if (keys) return async () => keys;
    const tokenFile = env['AWS_WEB_IDENTITY_TOKEN_FILE'];
    if (tokenFile) {
      const { AWS_ROLE_ARN: arn, AWS_ROLE_SESSION_NAME: sessionName } = env;
      if (!arn) throw invalid('role ARN is not set');
      return () => assumeRoleWithToken({ arn, sessionName }, tokenFile, surroundings);
    }
  }
  return loginOfProfile(profile, surroundings);
}

function environmentKeys(env: Environment): AwsCredentials | undefined {
  const accessKeyId = env['AWS_ACCESS_KEY_ID'] || env['AWS_ACCESS_KEY'];
  const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'] || env['AWS_SECRET_KEY'];
  if (!accessKeyId || !secretAccessKey) return undefined;
  return { accessKeyId, secretAccessKey, sessionToken: env['AWS_SESSION_TOKEN'] };
}

/** The login of a profile: first with its own or its source's credentials, then the role if there is one. */
function loginOfProfile(profile: AwsProfile, surroundings: AwsSurroundings): AwsLogin {
  const { settings, source, credentials } = profile;
  const arn = settings.get('role_arn');
  const sessionName = settings.get('role_session_name');
  const tokenFile = settings.get('web_identity_token_file');
  if (tokenFile && !credentials)
    return () => assumeRoleWithToken({ arn: arn ?? '', sessionName }, tokenFile, surroundings);

  const login = source ? loginOfProfile(source, surroundings) : ownLogin(profile, surroundings);
  if (!arn) return login;
  if (settings.has('mfa_serial'))
    throw invalid('assume role with MFA enabled, but AssumeRoleTokenProvider session option not set.');
  const externalId = settings.get('external_id');
  const seconds = Number(settings.get('duration_seconds'));
  // Like the SDK, which takes shorter times for a mistake.
  const duration = seconds >= 16 * 60 ? { durationSeconds: Math.floor(seconds) } : {};
  const role = { arn, sessionName, externalId, ...duration };
  return () => assumeRole(role, login, surroundings);
}

/** The login of a profile without a source and without its role. */
function ownLogin(profile: AwsProfile, surroundings: AwsSurroundings): AwsLogin {
  const { settings, credentials } = profile;
  if (credentials) return async () => credentials;
  const kind = settings.get('credential_source');
  if (kind) return loginOfKind(kind, surroundings);
  if (usesSso(profile) || settings.has('login_session'))
    throw new ArgoError('UNIMPLEMENTED', 'profiles for a sign-in with a browser (AWS SSO) are not supported');
  const command = settings.get('credential_process');
  if (command) return () => processCredentials(command, surroundings);
  return containerLogin(surroundings) ?? (() => instanceCredentials(surroundings));
}

function loginOfKind(kind: string, surroundings: AwsSurroundings): AwsLogin {
  if (kind === 'Ec2InstanceMetadata') return () => instanceCredentials(surroundings);
  if (kind === 'Environment') {
    const keys = environmentKeys(surroundings.env);
    return async () => {
      if (keys) return keys;
      throw new ArgoError('UNAUTHENTICATED', 'static credentials are empty');
    };
  }
  if (kind !== 'EcsContainer')
    throw invalid('credential_source values must be EcsContainer, Ec2InstanceMetadata, or Environment');
  const login = containerLogin(surroundings);
  if (login) return login;
  throw invalid(
    "EcsContainer was specified as the credential_source, but neither 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI' or AWS_CONTAINER_CREDENTIALS_FULL_URI' was set",
  );
}

function containerLogin(surroundings: AwsSurroundings): AwsLogin | undefined {
  const url = containerUrl(surroundings.env);
  return url === undefined ? undefined : () => containerCredentials(url, surroundings);
}
