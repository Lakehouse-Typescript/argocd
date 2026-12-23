/**
 * Compares `argocd-k8s-auth gcp` with the original: which requests it sends for each kind of credentials, and what it
 * prints.
 *
 * `RECORD=1 node --test test/cloud/google-logins.test.ts` runs the original again.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type Outcome as ProgramOutcome, runProgram } from '../programs/support.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const FIXTURE = join(import.meta.dirname, '../fixtures/cloud/google-logins.json');

/** `$HOME` stands for the home directory and `$FAKE` for the host of the fake Google. */
interface GoogleCase {
  readonly name: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, unknown>>;
  /** A text of ours that is different on purpose. */
  readonly error?: string;
}

interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body: unknown;
}

interface Outcome {
  readonly status: number;
  readonly token?: string;
  /** Minutes until the token expires, or the time if it is always the same. */
  readonly expires?: number | string;
  readonly error?: string;
  readonly calls: readonly Call[];
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const SERVICE_ACCOUNT = {
  type: 'service_account',
  client_email: 'guestbook@project.example.com',
  private_key_id: 'key-1',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'http://$FAKE/token',
};
const USER = {
  type: 'authorized_user',
  client_id: 'example-client',
  client_secret: 'throwaway/secret+example',
  refresh_token: 'throwaway-refresh-token',
  token_uri: 'http://$FAKE/token',
};
const EXTERNAL = {
  type: 'external_account',
  audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/guestbook',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  token_url: 'http://$FAKE/sts',
  credential_source: { file: '$HOME/subject' },
};
const IMPERSONATION =
  'http://$FAKE/v1/projects/-/serviceAccounts/guestbook@project.example.com:generateAccessToken';
const SUBJECT = { '$HOME/subject': ' throwaway.subject.token\n' };

const withKey = (name: string, content: unknown, more: Partial<GoogleCase> = {}): GoogleCase => ({
  name,
  env: { GOOGLE_APPLICATION_CREDENTIALS: '$HOME/key.json' },
  ...more,
  files: { '$HOME/key.json': content, ...more.files },
});

const NO_JSON =
  'google: error getting credentials using GOOGLE_APPLICATION_CREDENTIALS environment variable: the credentials file is not a JSON object';
const CASES: readonly GoogleCase[] = [
  withKey('service account', SERVICE_ACCOUNT),
  withKey('user', USER),
  {
    name: 'file of gcloud',
    files: { '$HOME/.config/gcloud/application_default_credentials.json': USER },
  },
  { name: 'metadata server', env: { GCE_METADATA_HOST: '$FAKE' } },
  withKey('file before the metadata server', USER, {
    env: { GOOGLE_APPLICATION_CREDENTIALS: '$HOME/key.json', GCE_METADATA_HOST: '$FAKE' },
  }),
  withKey('external account with a file', EXTERNAL, { files: SUBJECT }),
  withKey('external account with a JSON file', {
    ...EXTERNAL,
    credential_source: {
      file: '$HOME/key.json',
      format: { type: 'json', subject_token_field_name: 'subject_token_type' },
    },
  }),
  withKey('external account with a URL', {
    ...EXTERNAL,
    credential_source: {
      url: 'http://$FAKE/subject?audience=a',
      headers: { 'X-Guestbook': 'yes' },
      format: { type: 'json', subject_token_field_name: 'id_token' },
    },
  }),
  withKey(
    'external account that becomes a service account',
    { ...EXTERNAL, service_account_impersonation_url: IMPERSONATION },
    { files: SUBJECT },
  ),
  withKey(
    'external account with a shorter impersonation',
    {
      ...EXTERNAL,
      service_account_impersonation_url: IMPERSONATION,
      service_account_impersonation: { token_lifetime_seconds: 900 },
    },
    { files: SUBJECT },
  ),
  withKey(
    'external account with a client',
    { ...EXTERNAL, client_id: 'client', client_secret: 'throwaway' },
    { files: SUBJECT },
  ),
  withKey(
    'workforce',
    {
      ...EXTERNAL,
      audience: '//iam.googleapis.com/locations/global/workforcePools/pool/providers/guestbook',
      workforce_pool_user_project: 'guestbook-project',
    },
    { files: SUBJECT },
  ),
  withKey('impersonated service account', {
    type: 'impersonated_service_account',
    service_account_impersonation_url: IMPERSONATION,
    source_credentials: USER,
    delegates: ['projects/-/serviceAccounts/a@project.example.com'],
  }),

  { name: 'missing file', env: { GOOGLE_APPLICATION_CREDENTIALS: '$HOME/nope.json' } },
  withKey('file that is not JSON', 'throwaway secret', { error: NO_JSON }),
  withKey('file without a type', {}),
  withKey('unknown type', { type: 'moon' }, { error: 'Google credentials of type "moon" are not supported' }),
  withKey('refusal', { ...USER, token_uri: 'http://$FAKE/refusal' }),
  withKey('broken server', { ...USER, token_uri: 'http://$FAKE/broken' }),
  withKey('answer without a token', { ...USER, token_uri: 'http://$FAKE/nothing' }),
  withKey(
    'external account that is refused',
    { ...EXTERNAL, token_url: 'http://$FAKE/refusal' },
    { files: SUBJECT, error: 'oauth2: "invalid_grant" "expired"' },
  ),
  withKey('external account without a file', EXTERNAL),
  withKey(
    'external account of AWS',
    { ...EXTERNAL, credential_source: { environment_id: 'aws1', region_url: 'http://$FAKE/region' } },
    {
      error:
        'Google credentials of an external account are only supported with a file or a URL as credential_source',
    },
  ),
];

/** The token of a service account without what is different each time. Its signature must be right. */
function readAssertion(token: string): unknown {
  const [header = '', claims = '', signature = ''] = token.split('.');
  const isRight = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    createPublicKey(privateKey),
    Buffer.from(signature, 'base64url'),
  );
  const [head, { iat, exp, ...rest }] = [header, claims].map((part) =>
    JSON.parse(Buffer.from(part, 'base64url').toString()),
  );
  return { head, claims: rest, isRight, seconds: exp - iat, isFresh: Math.abs(Date.now() / 1000 - iat) < 60 };
}

function readBody(text: string, type: string): unknown {
  if (type.startsWith('application/json')) return JSON.parse(text);
  const form = Object.fromEntries(new URLSearchParams(text));
  return 'assertion' in form ? { ...form, assertion: readAssertion(form['assertion'] ?? '') } : form;
}

const TOKEN = { access_token: 'throwaway-access-token', token_type: 'Bearer', expires_in: 3599 };
const ANSWERS: Readonly<Record<string, readonly [number, unknown]>> = {
  '/token': [200, TOKEN],
  '/sts': [200, { ...TOKEN, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }],
  '/subject': [200, { id_token: 'throwaway.subject.url' }],
  '/computeMetadata/v1/instance/service-accounts/default/token': [200, TOKEN],
  '/refusal': [400, { error: 'invalid_grant', error_description: 'expired' }],
  '/broken': [503, 'try later'],
  '/nothing': [200, { token_type: 'Bearer' }],
};

describe('the login of Google Cloud', () => {
  let calls: Call[] = [];
  let host = '';
  const recorded = JSON.parse(process.env.RECORD ? '{}' : readFileSync(FIXTURE, 'utf8')) as Record<
    string,
    Outcome
  >;
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request.setEncoding('utf8')) text += chunk;
    const { method = '', url = '', headers } = request;
    const path = url.split('?')[0] ?? '';
    const known = ['authorization', 'content-type', 'metadata-flavor', 'x-guestbook'].filter(
      (h) => headers[h],
    );
    // The original also asks for the project, but does not use it.
    if (path === '/computeMetadata/v1/project/project-id') return void response.writeHead(404).end();
    calls.push({
      method,
      path: url,
      headers: Object.fromEntries(known.map((name) => [name, headers[name]])),
      body: text === '' ? '' : readBody(text, headers['content-type'] ?? ''),
    });
    const [status, answer] = path.endsWith(':generateAccessToken')
      ? [200, { accessToken: 'throwaway-service-token', expireTime: '2099-01-01T00:00:00Z' }]
      : (ANSWERS[path] ?? [404, 'not found']);
    response.writeHead(status, { 'content-type': 'application/json', 'metadata-flavor': 'Google' });
    response.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
  });
  before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    if (process.env.RECORD) writeFileSync(FIXTURE, `${JSON.stringify(recorded, undefined, 1)}\n`);
  });

  /** Runs a program in the surroundings of a case. */
  async function outcomeOf(
    { env = {}, files = {} }: GoogleCase,
    run: (env: Record<string, string>) => Promise<ProgramOutcome>,
  ): Promise<Outcome> {
    const home = await mkdtemp(join(tmpdir(), 'google-home-'));
    const fill = (text: string): string => text.replaceAll('$HOME', home).replaceAll('$FAKE', host);
    const clean = (text: string): string => text.replaceAll(home, '$HOME').replaceAll(host, '$FAKE');
    calls = [];
    try {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(fill(path)), { recursive: true });
        await writeFile(fill(path), fill(typeof content === 'string' ? content : JSON.stringify(content)));
      }
      const variables = Object.entries({ PATH: '/usr/bin:/bin', HOME: home, ...env });
      const { status, stdout, stderr } = await run(
        Object.fromEntries(variables.map(([name, value]) => [name, fill(value)])),
      );
      const common = { status, calls: JSON.parse(clean(JSON.stringify(calls))) as Call[] };
      if (status !== 0) return { ...common, error: clean((JSON.parse(stderr) as { msg: string }).msg) };
      const { expirationTimestamp: expires, token } = (
        JSON.parse(stdout) as { status: { expirationTimestamp: string; token: string } }
      ).status;
      const minutes = Math.round((Date.parse(expires) - Date.now()) / 60_000);
      return { ...common, token, expires: expires.startsWith('2099') ? expires : minutes };
    } finally {
      await rm(home, { recursive: true });
    }
  }

  const runOriginal = (env: Record<string, string>): Promise<ProgramOutcome> =>
    new Promise((resolve) => {
      const options = { env: { ...env, ARGOCD_BINARY_NAME: 'argocd-k8s-auth' }, timeout: 30_000 };
      execFile(ORIGINAL, ['gcp'], options, (error, stdout, stderr) =>
        resolve({ status: Number(error?.code ?? 0), stdout, stderr }),
      );
    });

  for (const testCase of CASES) {
    it(testCase.name, async () => {
      if (process.env.RECORD) recorded[testCase.name] = await outcomeOf(testCase, runOriginal);
      const original = recorded[testCase.name];
      assert.ok(original, 'the original has not been recorded with this case: run the test with RECORD=1');
      const ours = await outcomeOf(testCase, (env) => runProgram('argocd-k8s-auth', ['gcp'], { env }));
      const { error = original.error } = testCase;
      assert.deepEqual(ours, { ...original, ...(error !== undefined && { error }) });
    });
  }
});
