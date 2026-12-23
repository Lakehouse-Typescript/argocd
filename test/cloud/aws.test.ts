/** Where AWS keys come from, in the cases that the original handles differently or cannot show. */
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type AwsConfigOptions, loadAwsConfig } from '../../src/cloud/aws.ts';
import type { CloudSend } from '../../src/cloud/http.ts';
import { ArgoError, isArgoError } from '../../src/errors.ts';
import { temporaryDirectory } from '../git/support.ts';
import { type AwsCall, answerCall, awsCall, type FakeAnswer, jsonKeys } from './fake-aws.ts';

const directory = temporaryDirectory();
const inDirectory = (name: string, content: string): string => {
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
};
const NOTHING = {
  AWS_REGION: 'eu-west-1',
  AWS_CONFIG_FILE: '/nonexistent',
  AWS_SHARED_CREDENTIALS_FILE: '/nonexistent',
};

interface Fake {
  readonly send: CloudSend;
  readonly calls: AwsCall[];
}

/** Answers like AWS, unless `answer` knows better. */
function fakeAws(answer: (call: AwsCall) => FakeAnswer | undefined = () => undefined): Fake {
  const calls: AwsCall[] = [];
  const send: CloudSend = async ({ url, method = 'GET', headers = {}, body = '' }) => {
    const { host, pathname } = new URL(url);
    const isPlain = pathname.startsWith('/latest') || headers['authorization'] === undefined;
    const path = isPlain ? pathname : `${host}${pathname}`.replace(/^[\d.]+(?::\d+)?(?=\/)/, '');
    const call = awsCall(method, path, String(body), headers['authorization']);
    calls.push(call);
    const { status, body: text } = answer(call) ?? answerCall(call);
    return { status, statusText: `${status} status`, headers: {}, text };
  };
  return { send, calls };
}

const load = (env: Record<string, string>, options: Partial<AwsConfigOptions> = {}) =>
  loadAwsConfig({ env: { ...NOTHING, ...env }, signal: undefined, send: fakeAws().send, ...options });

const keysFor = async (env: Record<string, string>, options: Partial<AwsConfigOptions> = {}) =>
  (await load(env, options)).credentials();

const PREFIX = 'get identity: get credentials: failed to refresh cached credentials, ';

describe('keys of the container', () => {
  const env = { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1/container' };

  it('are asked for with the token without the line break of its file', async () => {
    const { send, calls } = fakeAws();
    const file = inDirectory('container-token', 'token-of-the-pod\n');
    const keys = await keysFor({ ...env, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: file }, { send });
    assert.equal(keys.accessKeyId, 'ASIAEXAMPLECONTAINER');
    assert.deepEqual(
      calls.map(({ login }) => login),
      ['token-of-the-pod'],
    );
  });

  it('are not asked for with a token that has more header fields', async () => {
    const { send, calls } = fakeAws();
    const token = { ...env, AWS_CONTAINER_AUTHORIZATION_TOKEN: 'secret\r\nHost: example.com' };
    await assert.rejects(keysFor(token, { send }), {
      message: `${PREFIX}authorization token contains invalid newline sequence`,
    });
    assert.deepEqual(calls, []);
  });

  it('are missing when the answer has none', async () => {
    const answers: [FakeAnswer, string][] = [
      [{ status: 200, body: '{}' }, 'no credentials in the answer'],
      [{ status: 200, body: 'secret' }, 'the answer of the metadata service is not a JSON object'],
      [{ status: 500, body: 'secret' }, 'the metadata service answered 500 status'],
    ];
    for (const [answer, message] of answers) {
      const { send } = fakeAws(() => answer);
      await assert.rejects(keysFor(env, { send }), { code: 'UNAUTHENTICATED', message: PREFIX + message });
    }
  });

  it('only come from the machine itself, from ECS and EKS, or over https', async () => {
    const isAllowed = async (url: string): Promise<boolean> => {
      const { send, calls } = fakeAws(() => ({ status: 200, body: jsonKeys('X') }));
      await keysFor({ AWS_CONTAINER_CREDENTIALS_FULL_URI: url }, { send }).catch((error: unknown) => {
        assert.ok(isArgoError(error, 'CONFIG_INVALID'), String(error));
      });
      return calls.length > 0;
    };
    for (const url of [
      'http://127.0.0.1/a',
      'http://127.9.9.9:8080/a',
      'http://[::1]/a',
      'http://localhost/a',
      'http://169.254.170.2/a',
      'http://169.254.170.23/v1/credentials',
      'http://[fd00:ec2::23]/v1/credentials',
      'https://keys.example.com/a',
    ])
      assert.equal(await isAllowed(url), true, url);
    for (const url of [
      'http://192.0.2.1/a',
      'http://169.254.169.254/latest',
      'http://127.0.0.1@192.0.2.1/a',
      'http://[2001:db8::1]/a',
      'http://0.0.0.0/a',
      'file:///etc/passwd',
      'no url',
    ])
      assert.equal(await isAllowed(url), false, url);
  });

  it('are at the address of ECS when only a path is given', async () => {
    const urls: string[] = [];
    const send: CloudSend = async ({ url }) => {
      urls.push(url);
      return { status: 200, statusText: '200 OK', headers: {}, text: jsonKeys('X') };
    };
    await keysFor({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/a', ...env }, { send });
    assert.deepEqual(urls, ['http://169.254.170.2/v2/a']);
  });
});

describe('keys of the instance', () => {
  const withoutTokens = (status: number) =>
    fakeAws(({ path }) => (path.endsWith('/token') ? { status, body: '' } : undefined));

  it('are read without a token from old services', async () => {
    const { send, calls } = withoutTokens(404);
    assert.equal((await keysFor({}, { send })).accessKeyId, 'ASIAEXAMPLENODE');
    assert.deepEqual(
      calls.map(({ method }) => method),
      ['PUT', 'GET', 'GET'],
    );
  });

  it('are read without a token when the way to the service is too long for one', async () => {
    const { send: answer } = fakeAws();
    const send: CloudSend = async (request) => {
      if (request.method === 'PUT') throw new ArgoError('TIMEOUT', 'too slow');
      return answer(request);
    };
    assert.equal((await keysFor({}, { send })).accessKeyId, 'ASIAEXAMPLENODE');
    const strict = { AWS_EC2_METADATA_V1_DISABLED: 'true' };
    await assert.rejects(keysFor(strict, { send }), {
      message: `${PREFIX}no EC2 IMDS role found, too slow`,
    });
  });

  it('are missing when the token is refused', async () => {
    await assert.rejects(keysFor({}, { send: withoutTokens(400).send }), {
      code: 'UNAUTHENTICATED',
      message: `${PREFIX}no EC2 IMDS role found, the metadata service answered 400 status`,
    });
  });
});

describe('keys of a process', () => {
  const marker = join(directory, 'marker');
  const script = inDirectory(
    'process',
    `#!/bin/sh
case "$1" in
  keys) printf '{"Version":1,"AccessKeyId":"%s","SecretAccessKey":"throwaway"}' "$2" ;;
  fail) echo "secret output"; echo "secret problem" >&2; exit 3 ;;
  much) head -c 3000000 /dev/zero ;;
  text) echo "secret output" ;;
  read) read -r line; printf '{"Version":1,"AccessKeyId":"read %s","SecretAccessKey":"throwaway"}' "$line" ;;
  wait) exec sleep 30 ;;
esac
`,
  );
  chmodSync(script, 0o755);
  const run = (command: string, signal?: AbortSignal) => {
    const config = inDirectory('config', `[default]\ncredential_process = ${command}\n`);
    return keysFor({ AWS_CONFIG_FILE: config }, { signal });
  };

  it('get the arguments as they are quoted', async () => {
    for (const [command, key] of [
      [`${script} keys "a  b"`, 'a  b'],
      [`${script} keys 'a $HOME \`b\` |;&'`, 'a $HOME `b` |;&'],
      [`${script} keys a\\ b`, 'a b'],
      [`${script} keys ""`, undefined],
    ] as const) {
      if (key === undefined) await assert.rejects(run(command), /missing AccessKeyId in process output$/);
      else assert.equal((await run(command)).accessKeyId, key);
    }
  });

  it('do not come from a shell', async () => {
    for (const command of [
      `${script} keys $HOME`,
      `${script} keys "$HOME"`,
      `${script} keys "$(touch ${marker})"`,
      `${script} keys \`touch ${marker}\``,
      `${script} keys a; touch ${marker}`,
      `${script} keys a && touch ${marker}`,
      `${script} keys a > ${marker}`,
      `A=1 ${script} keys a`,
      '~/process keys a',
    ]) {
      await assert.rejects(run(command), {
        message: `${PREFIX}process provider error: variables, pipes and other features of a shell are not supported`,
      });
    }
  });

  it('are explained without the output and the arguments', async () => {
    for (const [command, message] of [
      [`${script} fail secret`, 'process provider error: error in credential_process: exit status 3'],
      [`${script} much secret`, 'process provider error: the program wrote too much'],
      [`${script} text secret`, 'the answer of credential_process is not a JSON object'],
      ['/nonexistent secret', 'process provider error: the program of credential_process was not found'],
    ] as const)
      await assert.rejects(run(command), { message: PREFIX + message });
  });

  it('do not wait for an input', async () => {
    assert.equal((await run(`${script} read`)).accessKeyId, 'read ');
  });

  it('are given up when the caller does', async () => {
    const start = performance.now();
    await assert.rejects(run(`${script} wait`, AbortSignal.timeout(200)));
    assert.ok(performance.now() - start < 5000);
  });
});

describe('the identity of AWS', () => {
  const KEYS = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'throwaway' };
  const role = 'arn:aws:iam::123456789012:role/reader';

  it('is asked for once by calls at the same time, and again when it expires', async () => {
    let lifetime = 3600;
    const { send, calls } = fakeAws((call) => {
      const { status, body } = answerCall(call);
      const expires = new Date(Date.now() + lifetime * 1000).toISOString();
      return { status, body: body.replace('2099-01-01T00:00:00Z', expires) };
    });
    const config = (await load(KEYS, { send })).withRole(role);
    await Promise.all([config.credentials(), config.credentials()]);
    await config.credentials();
    assert.equal(calls.length, 1);

    lifetime = 30;
    const short = (await load(KEYS, { send })).withRole(role);
    await short.credentials();
    await short.credentials();
    assert.equal(calls.length, 3);
  });

  it('is asked for again when STS is busy, but not when it refuses', async () => {
    const attempts = async (status: number): Promise<number> => {
      const { send, calls } = fakeAws(() => (calls.length < 2 ? { status, body: '' } : undefined));
      await (await load(KEYS, { send }))
        .withRole(role)
        .credentials()
        .catch(() => undefined);
      return calls.length;
    };
    assert.deepEqual([await attempts(503), await attempts(403)], [2, 1]);
  });

  it('is not shown when AWS explains why a signature is wrong', async () => {
    const message = 'Wrong signature.\n\nThe canonical string should have been\nx-amz-security-token:secret';
    const body = `<Error><Code>SignatureDoesNotMatch</Code><Message>${message}</Message></Error>`;
    const { send } = fakeAws(() => ({ status: 403, body }));
    await assert.rejects((await load(KEYS, { send })).withRole(role).credentials(), {
      message: `${PREFIX}operation error STS: AssumeRole, https response error StatusCode: 403, RequestID: , api error SignatureDoesNotMatch: Wrong signature.`,
    });
  });

  it('cannot be that of a person in a browser', async () => {
    const config = inDirectory('sso', '[default]\nsso_session = a\nsso_account_id = 1\nsso_role_name = b\n');
    await assert.rejects(load({ AWS_CONFIG_FILE: config }), {
      code: 'UNIMPLEMENTED',
      message: 'profiles for a sign-in with a browser (AWS SSO) are not supported',
    });
  });

  it('does not need the files to exist', async () => {
    assert.equal((await keysFor(KEYS)).accessKeyId, 'AKIDEXAMPLE');
  });
});

describe('the endpoint of a service', () => {
  const endpointOf = async (env: Record<string, string>, label = 'STS'): Promise<string> =>
    (await load(env)).endpoint({ name: label.toLowerCase(), label }).href;

  it('has settings with its name', async () => {
    const env = { AWS_ENDPOINT_URL_RESOURCE_GROUPS_TAGGING_API: 'http://tagging.example.com' };
    assert.equal(await endpointOf(env, 'Resource Groups Tagging API'), 'http://tagging.example.com/');
  });

  it('is not at a host that the region makes up', async () => {
    for (const region of ['a.example.com/', 'x@example.com', 'eu-west-1#', '-a', 'a'.repeat(64)]) {
      await assert.rejects(endpointOf({ AWS_REGION: region }), {
        code: 'CONFIG_INVALID',
        message: `failed to bind endpoint params, invalid input region ${region}`,
      });
    }
  });

  it('is not a custom one with FIPS', async () => {
    const env = { AWS_USE_FIPS_ENDPOINT: 'true', AWS_ENDPOINT_URL: 'http://aws.example.com' };
    await assert.rejects(endpointOf(env), /FIPS and custom endpoint are not supported$/);
  });
});
