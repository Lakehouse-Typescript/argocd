/** Surroundings in which `argocd-k8s-auth aws` looks for its identity. The keys are made up and open nothing. */

/** A case; `$HOME` stands for the home directory, `$FAKE` for the URL of the fake AWS. */
export interface AwsCase {
  readonly name: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Files by path. Those with `#!` can be run. */
  readonly files?: Readonly<Record<string, string>>;
}

const KEYS = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'throwaway-example-secret' };
const IRELAND = { AWS_REGION: 'eu-west-1' };
const STATIC = { ...KEYS, ...IRELAND };
const FAKE_STS = { AWS_ENDPOINT_URL_STS: '$FAKE' };
const CLUSTER = ['--cluster-name', 'guestbook'];
const ROLE = 'arn:aws:iam::123456789012:role';
const TOKEN = { '$HOME/token': 'throwaway.token.example\n' };

const inRegion = (region: string, more: Readonly<Record<string, string>> = {}): AwsCase => ({
  name: `region ${region} ${Object.keys(more).join(' ')}`.trim(),
  args: CLUSTER,
  env: { ...KEYS, AWS_REGION: region, ...more },
});

const withCluster = (name: string): AwsCase => ({
  name: `cluster ${JSON.stringify(name)}`,
  args: ['--cluster-name', name],
  env: STATIC,
});

const withFiles = (
  name: string,
  { config = '', credentials = '', args = [], env = {}, files = {} }: ProfileCase,
): AwsCase => ({
  name,
  args: [...CLUSTER, ...args],
  env: { ...FAKE_STS, ...env },
  files: {
    ...files,
    ...(config && { '$HOME/.aws/config': config }),
    ...(credentials && { '$HOME/.aws/credentials': credentials }),
  },
});

interface ProfileCase extends Omit<AwsCase, 'name'> {
  readonly config?: string;
  readonly credentials?: string;
}

const keysOf = (name: string): string =>
  `aws_access_key_id = AKIDEXAMPLE${name}\naws_secret_access_key = throwaway-secret-${name}\n`;
const DEFAULT_KEYS = `[default]\n${keysOf('DEFAULT')}`;
const PROCESS = {
  '$HOME/print-keys': `#!/bin/sh
printf '{"Version":1,"AccessKeyId":"AKIDEXAMPLE%s","SecretAccessKey":"throwaway-secret-%s","SessionToken":"t"}' "$1" "$2"
`,
};

/** Cases in which the original gets a token. */
export const LOGINS: readonly AwsCase[] = [
  { name: 'session token', args: CLUSTER, env: { ...STATIC, AWS_SESSION_TOKEN: 'a/b+c==' } },
  { name: 'other names', args: CLUSTER, env: { ...IRELAND, AWS_ACCESS_KEY: 'AKID', AWS_SECRET_KEY: 's' } },
  { name: 'default region', args: CLUSTER, env: { ...KEYS, AWS_DEFAULT_REGION: 'eu-north-1' } },
  { name: 'no region but an endpoint', args: CLUSTER, env: { ...KEYS, ...FAKE_STS } },
  { name: 'no cluster', env: STATIC },
  ...['guest book', '  two  spaces  ', 'ä+%/?&=;,"\\\'', '--', 'x\ty', '\u{1f600}'].map(withCluster),
  ...[
    'us-east-1',
    'us-west-2',
    'cn-north-1',
    'cn-northwest-1',
    'us-gov-west-1',
    'us-iso-east-1',
    'us-isob-east-1',
    'eu-isoe-west-1',
    'us-isof-south-1',
    'eusc-de-east-1',
    'ap-southeast-7',
    'mars-north-1',
    'nowhere',
  ].map((region) => inRegion(region)),
  ...['us-east-1', 'eu-west-1', 'us-gov-west-1', 'cn-north-1'].flatMap((region) => [
    inRegion(region, { AWS_USE_FIPS_ENDPOINT: 'true' }),
    inRegion(region, { AWS_USE_DUALSTACK_ENDPOINT: 'true' }),
  ]),
  inRegion('us-east-1', { AWS_USE_FIPS_ENDPOINT: 'true', AWS_USE_DUALSTACK_ENDPOINT: 'true' }),
  inRegion('us-east-1', { AWS_STS_REGIONAL_ENDPOINTS: 'legacy' }),

  {
    name: 'endpoint',
    args: CLUSTER,
    env: { ...STATIC, AWS_ENDPOINT_URL: 'http://aws.example.com:8080/a/b/' },
  },
  {
    name: 'endpoint of the service',
    args: CLUSTER,
    env: {
      ...STATIC,
      AWS_ENDPOINT_URL: 'http://aws.example.com',
      AWS_ENDPOINT_URL_STS: 'https://sts.example.com',
    },
  },
  {
    name: 'endpoint that is ignored',
    args: CLUSTER,
    env: {
      ...STATIC,
      AWS_ENDPOINT_URL: 'http://aws.example.com',
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    },
  },

  { name: 'role', args: [...CLUSTER, '--role-arn', `${ROLE}/reader`], env: { ...STATIC, ...FAKE_STS } },
  {
    name: 'role with a path and a session',
    args: [...CLUSTER, '--role-arn', `${ROLE}/team/reader`],
    env: { ...STATIC, ...FAKE_STS, AWS_SESSION_TOKEN: 'a/b+c==', AWS_REGION: 'cn-north-1' },
  },
  {
    name: 'web identity',
    args: CLUSTER,
    env: {
      ...IRELAND,
      ...FAKE_STS,
      AWS_WEB_IDENTITY_TOKEN_FILE: '$HOME/token',
      AWS_ROLE_ARN: `${ROLE}/pod`,
      AWS_ROLE_SESSION_NAME: 'guestbook-session',
    },
    files: TOKEN,
  },
  {
    name: 'web identity without a session name, then a role',
    args: [...CLUSTER, '--role-arn', `${ROLE}/reader`],
    env: { ...IRELAND, ...FAKE_STS, AWS_WEB_IDENTITY_TOKEN_FILE: '$HOME/token', AWS_ROLE_ARN: `${ROLE}/pod` },
    files: TOKEN,
  },
  {
    name: 'container',
    args: CLUSTER,
    env: {
      ...IRELAND,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: '$FAKE/container',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'container-token',
    },
  },
  {
    name: 'container with a token file',
    args: CLUSTER,
    env: {
      ...IRELAND,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: '$FAKE/container',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'not this one',
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: '$HOME/token',
    },
    files: { '$HOME/token': 'container-token-of-the-file' },
  },
  {
    name: 'instance',
    args: CLUSTER,
    env: { ...IRELAND, AWS_EC2_METADATA_SERVICE_ENDPOINT: '$FAKE' },
  },

  withFiles('default profile', { config: '[default]\nregion = eu-west-1\n', credentials: DEFAULT_KEYS }),
  withFiles('keys in the config file', { config: `${DEFAULT_KEYS}region=eu-west-1` }),
  withFiles('two default sections', {
    config: `[default]\nregion = us-west-1\n${keysOf('PLAIN')}[profile default]\nregion = eu-west-2\n${keysOf('PREFIXED')}`,
  }),
  withFiles('both files have the profile', {
    config: `[default]\nregion = eu-west-1\n${keysOf('CONFIG')}`,
    credentials: `[default]\nregion = eu-west-3\n${keysOf('CREDENTIALS')}aws_session_token = a=b # comment\n`,
  }),
  withFiles('keys of the environment before the profile of the environment', {
    config: `[profile other]\nregion = eu-west-1\n${keysOf('OTHER')}`,
    env: { ...KEYS, AWS_PROFILE: 'other' },
  }),
  withFiles('profile of the environment', {
    config: '[profile other]\nregion = eu-west-1\n',
    credentials: `${DEFAULT_KEYS}[other]\n${keysOf('OTHER')}`,
    env: { AWS_PROFILE: 'other' },
  }),
  withFiles('default profile of the environment', {
    config: `[profile other]\nregion = eu-west-1\n${keysOf('OTHER')}`,
    env: { AWS_DEFAULT_PROFILE: 'other' },
  }),
  withFiles('profile of the flag before everything else', {
    config: `[profile flag]\nregion = eu-west-1\n${keysOf('FLAG')}[profile env]\n${keysOf('ENV')}`,
    env: { ...KEYS, AWS_PROFILE: 'env', AWS_SESSION_TOKEN: 'not this one' },
    args: ['--profile', 'flag'],
  }),
  withFiles('region of the environment before that of the profile', {
    config: `[profile flag]\nregion = eu-west-1\n${keysOf('FLAG')}`,
    env: { AWS_REGION: 'eu-south-1' },
    args: ['--profile', 'flag'],
  }),
  withFiles('files at other places', {
    env: {
      AWS_CONFIG_FILE: '$HOME/my config',
      AWS_SHARED_CREDENTIALS_FILE: '$HOME/my-keys',
      AWS_PROFILE: 'a b',
    },
    files: {
      '$HOME/my config': '[profile a b]\nregion = eu-west-1\n',
      '$HOME/my-keys': `[a b]\n${keysOf('SPACE')}`,
    },
  }),
  withFiles('comments, spaces and case', {
    config: `# first\n; second\n[ profile   odd ] # third\n  REGION\t=  eu-west-1   ; fourth\n${keysOf('ODD').toUpperCase().replaceAll('AWS_', 'Aws_')}\n`,
    args: ['--profile', 'odd'],
  }),
  withFiles('role with a source profile', {
    config: `[default]\nregion = eu-west-1\n[profile reader]\nrole_arn = ${ROLE}/reader\nsource_profile = default\nexternal_id = guest/book\nrole_session_name = session-1\nduration_seconds = 3600\nregion = eu-west-2\n`,
    credentials: DEFAULT_KEYS,
    args: ['--profile', 'reader'],
  }),
  withFiles('role with a short duration', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/reader\nsource_profile = keys\nduration_seconds = 60\n[profile keys]\n${keysOf('SOURCE')}`,
  }),
  withFiles('chain of roles', {
    config: `[profile a]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = b\n[profile b]\nrole_arn = ${ROLE}/b\nsource_profile = c\n[profile c]\n${keysOf('CHAIN')}`,
    args: ['--profile', 'a', '--role-arn', `${ROLE}/last`],
  }),
  withFiles('profile that is its own source', {
    config: `[profile self]\nregion = eu-west-1\nrole_arn = ${ROLE}/self\nsource_profile = self\n${keysOf('SELF')}`,
    args: ['--profile', 'self'],
  }),
  withFiles('role with the keys of the environment', {
    config: `[profile env]\nregion = eu-west-1\nrole_arn = ${ROLE}/reader\ncredential_source = Environment\n`,
    env: KEYS,
    args: ['--profile', 'env'],
  }),
  withFiles('role with the keys of the container', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/reader\ncredential_source = EcsContainer\n`,
    env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: '$FAKE/container' },
  }),
  withFiles('role with the keys of the instance', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/reader\ncredential_source = Ec2InstanceMetadata\nec2_metadata_service_endpoint = $FAKE\n`,
  }),
  withFiles('web identity of a profile', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/web\nweb_identity_token_file = $HOME/token\nrole_session_name = s\n`,
    files: TOKEN,
  }),
  withFiles('role with the web identity of its source', {
    config: `[profile a]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = web\n[profile web]\nrole_arn = ${ROLE}/web\nweb_identity_token_file = $HOME/token\n`,
    files: TOKEN,
    args: ['--profile', 'a'],
  }),
  withFiles('process', {
    config: `[default]\nregion = eu-west-1\ncredential_process = $HOME/print-keys ONE "two words"\n`,
    files: PROCESS,
  }),
  withFiles('role with the process of its source', {
    config: `[profile a]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = p\n[profile p]\ncredential_process = "$HOME/print-keys" 'O N E' two\\ words\n`,
    files: PROCESS,
    args: ['--profile', 'a'],
  }),
  withFiles('process that is not needed', {
    config: `[default]\nregion = eu-west-1\ncredential_process = false\n${keysOf('FIXED')}`,
  }),
  withFiles('endpoint of the profile', {
    config: `[default]\nregion = eu-west-1\nendpoint_url = http://profile.example.com\n${keysOf('E')}`,
    env: { AWS_ENDPOINT_URL_STS: '' },
  }),
  withFiles('endpoint of a services section', {
    config: `[default]\nregion = eu-west-1\nendpoint_url = http://profile.example.com\nservices = local\n${keysOf('E')}[services local]\nsqs =\n  endpoint_url = http://sqs.example.com\nsts =\n  endpoint_url = http://sts.example.com\n`,
    env: { AWS_ENDPOINT_URL_STS: '' },
  }),
  withFiles('endpoint of the profile that is ignored', {
    config: `[default]\nregion = eu-west-1\nendpoint_url = http://profile.example.com\nignore_configured_endpoint_urls = true\n${keysOf('E')}`,
    env: { AWS_ENDPOINT_URL_STS: '' },
  }),
  withFiles('FIPS and dual stack of the profile', {
    config: `[default]\nregion = us-east-2\nuse_fips_endpoint = true\nuse_dualstack_endpoint = true\n${keysOf('E')}`,
    env: { AWS_ENDPOINT_URL_STS: '' },
  }),
  withFiles('settings for a browser are not used when there are keys', {
    config: `[default]\nregion = eu-west-1\nsso_session = s\nsso_account_id = 1\nsso_role_name = r\n[sso-session s]\nsso_region = eu-west-1\nsso_start_url = https://sso.example.com\n`,
    env: KEYS,
  }),
];

/** Cases in which the original fails, which takes it a minute. */
export const FAILURES: readonly AwsCase[] = [
  { name: 'no region', args: CLUSTER, env: KEYS },
  { name: 'wrong region', args: CLUSTER, env: { ...KEYS, AWS_REGION: 'eu west/1' } },
  { name: 'nothing', args: CLUSTER, env: { ...IRELAND, AWS_EC2_METADATA_DISABLED: 'true' } },
  { name: 'unknown profile', args: [...CLUSTER, '--profile', 'nope'], env: STATIC },
  { name: 'unknown profile of the environment', args: CLUSTER, env: { ...STATIC, AWS_PROFILE: 'nope' } },
  withFiles('half of a key', {
    config: '[default]\nregion = eu-west-1\naws_access_key_id = AKIDEXAMPLE\n',
  }),
  withFiles('source that does not exist', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = nope\n`,
  }),
  withFiles('source without credentials', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = empty\n[profile empty]\nregion = eu-west-1\n`,
  }),
  withFiles('two kinds of credentials', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = b\ncredential_source = Environment\n[profile b]\n${keysOf('B')}`,
  }),
  withFiles('source without a role', {
    config: `[default]\nregion = eu-west-1\nsource_profile = b\n[profile b]\n${keysOf('B')}`,
  }),
  withFiles('unknown credential source', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\ncredential_source = Moon\n`,
  }),
  withFiles('role with MFA', {
    config: `[default]\nregion = eu-west-1\nrole_arn = ${ROLE}/a\nsource_profile = b\nmfa_serial = 1\n[profile b]\n${keysOf('B')}`,
  }),
  withFiles('process with another version', {
    config: `[default]\nregion = eu-west-1\ncredential_process = echo '{"Version":2}'\n`,
  }),
  withFiles('process without a key', {
    config: `[default]\nregion = eu-west-1\ncredential_process = echo '{"Version":1,"SecretAccessKey":"s"}'\n`,
  }),
  withFiles('role that is forbidden', {
    env: STATIC,
    args: ['--role-arn', `${ROLE}/forbidden`],
  }),
  withFiles('web identity that is forbidden', {
    env: { ...IRELAND, AWS_WEB_IDENTITY_TOKEN_FILE: '$HOME/token', AWS_ROLE_ARN: `${ROLE}/forbidden` },
    files: TOKEN,
  }),
  withFiles('web identity without a role', {
    env: { ...IRELAND, AWS_WEB_IDENTITY_TOKEN_FILE: '$HOME/token' },
    files: TOKEN,
  }),
  withFiles('web identity without a file', {
    env: { ...IRELAND, AWS_WEB_IDENTITY_TOKEN_FILE: '$HOME/nope', AWS_ROLE_ARN: `${ROLE}/pod` },
  }),
  withFiles('container at a strange address', {
    env: { ...IRELAND, AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://192.0.2.1/keys' },
  }),
  withFiles('container that is broken', {
    env: { ...IRELAND, AWS_CONTAINER_CREDENTIALS_FULL_URI: '$FAKE/broken' },
  }),
];
