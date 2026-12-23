/** Profiles in the shared config files of AWS: `~/.aws/config` and `~/.aws/credentials`. */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Environment } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { type IniSection, parseIni } from './aws-ini.ts';
import type { AwsCredentials } from './aws-signature.ts';

/** The settings of a profile, and of the one that provides its credentials. */
export interface AwsProfile {
  /** Settings by their names in the file. */
  readonly settings: ReadonlyMap<string, string>;
  /** Fixed keys. */
  readonly credentials?: AwsCredentials | undefined;
  /** The profile named by `source_profile`, whose credentials may assume the role of this one. */
  readonly source?: AwsProfile | undefined;
  /** Settings by service, from the section that `services` names. */
  readonly services?: IniSection | undefined;
}

const PREFIX = 'profile ';
const KEYS = ['aws_access_key_id', 'aws_secret_access_key'] as const;
const NEEDS_ROLE = ['source_profile', 'credential_source', 'web_identity_token_file'];
const CREDENTIAL_TYPES = [
  'source_profile',
  'credential_source',
  'credential_process',
  'web_identity_token_file',
];
const ROLE_SETTINGS = ['role_arn', 'external_id', 'mfa_serial', 'role_session_name', 'source_profile'];
/** Has no effect in the credentials file, if the config file has the same profile. */
const ONLY_IN_CONFIG = ['services', 'endpoint_url', 'ignore_configured_endpoint_urls'];

const invalid = (message: string): ArgoError => new ArgoError('CONFIG_INVALID', message);

/** Reads a profile. If nobody asked for a profile, it is not an error that there is no default one. */
export async function readAwsProfile(env: Environment, requested?: string): Promise<AwsProfile> {
  const files = new ProfileFiles(
    await readSections(env, 'AWS_CONFIG_FILE', 'config'),
    await readSections(env, 'AWS_SHARED_CREDENTIALS_FILE', 'credentials'),
  );
  const name = requested || env['AWS_PROFILE'];
  if (name) return files.profile(name);
  const fallback = env['AWS_DEFAULT_PROFILE'] || 'default';
  return files.has(fallback) ? files.profile(fallback) : { settings: new Map() };
}

async function readSections(
  env: Environment,
  variable: string,
  name: string,
): Promise<Map<string, IniSection>> {
  const path = env[variable] || join(env['HOME'] || homedir(), '.aws', name);
  // A file that cannot be read counts as empty.
  return parseIni(await readFile(path, 'utf8').catch(() => ''));
}

class ProfileFiles {
  readonly #sections = new Map<string, IniSection>();
  /** Profiles with only one half of a key. */
  readonly #partial = new Set<string>();

  constructor(config: Map<string, IniSection>, credentials: Map<string, IniSection>) {
    // `[profile default]` wins over `[default]`.
    const isPrefixed = ([name]: [string, IniSection]): boolean => name.startsWith(PREFIX);
    for (const [name, section] of [...config].filter((entry) => !isPrefixed(entry)))
      if (name === 'default' || name.startsWith('services ')) this.#set(name, section);
    for (const [name, section] of [...config].filter(isPrefixed))
      this.#set(name.slice(PREFIX.length), section);

    for (const [name, section] of credentials) {
      if (name.startsWith(PREFIX)) continue;
      const known = this.#sections.get(name);
      const merged = [...section].filter(([key]) => !known || !ONLY_IN_CONFIG.includes(key));
      this.#set(name, section);
      this.#sections.set(name, new Map([...(known ?? []), ...merged]));
    }
  }

  #set(name: string, section: IniSection): void {
    this.#sections.set(name, section);
    if (section.has(KEYS[0]) === section.has(KEYS[1])) this.#partial.delete(name);
    else this.#partial.add(name);
  }

  has(name: string): boolean {
    return this.#sections.has(name);
  }

  /** `visited` has the profiles that led to this one through `source_profile`. */
  profile(name: string, visited: ReadonlySet<string> = new Set()): AwsProfile {
    const section = this.#sections.get(name);
    if (!section) throw new ArgoError('NOT_FOUND', `failed to get shared config profile, ${name}`);
    if (this.#partial.has(name))
      throw invalid(
        `error fetching config from profile, ${name}, partial credentials found for profile ${name}`,
      );
    const settings = new Map<string, string>();
    for (const [key, value] of section)
      if (typeof value === 'string' && value !== '') settings.set(key, value);

    const untyped = NEEDS_ROLE.find((key) => settings.has(key));
    // A profile may name itself as the source: its role is then assumed with its own keys.
    if (visited.has(name)) for (const key of ROLE_SETTINGS) settings.delete(key);
    else if (untyped !== undefined && !settings.has('role_arn'))
      throw invalid(`credential type ${untyped} requires role_arn, profile ${name}`);
    const credentials = fixedKeys(settings);
    if (visited.size > 0 && credentials) return { settings, credentials };

    if (CREDENTIAL_TYPES.filter((key) => settings.has(key)).length > 1) {
      throw invalid(
        'only one credential type may be specified per profile: source profile, credential source, credential process, web identity token',
      );
    }
    const services = this.#sections.get(`services ${settings.get('services')}`);
    const sourceName = settings.get('source_profile');
    if (sourceName === undefined) return { settings, credentials, services };
    const source = this.#source(settings.get('role_arn') ?? '', sourceName, new Set([...visited, name]));
    return { settings, source, services };
  }

  #source(role: string, name: string, visited: ReadonlySet<string>): AwsProfile {
    const context = `failed to load assume role ${role}, of profile ${name}`;
    if (!this.has(name)) throw invalid(`${context}, failed to get shared config profile, ${name}`);
    const source = this.profile(name, visited);
    const { settings, credentials } = source;
    const hasCredentials =
      credentials || CREDENTIAL_TYPES.some((key) => settings.has(key)) || usesSso(source);
    if (!hasCredentials) throw invalid(`${context}, the profile has no credentials`);
    return source;
  }
}

/** True for a profile whose user signs in with a browser. */
export const usesSso = ({ settings }: AwsProfile): boolean =>
  ['sso_session', 'sso_region', 'sso_start_url', 'sso_account_id', 'sso_role_name'].some((key) =>
    settings.has(key),
  );

function fixedKeys(settings: ReadonlyMap<string, string>): AwsCredentials | undefined {
  const [accessKeyId, secretAccessKey] = KEYS.map((key) => settings.get(key));
  if (accessKeyId === undefined || secretAccessKey === undefined) return undefined;
  return { accessKeyId, secretAccessKey, sessionToken: settings.get('aws_session_token') };
}
