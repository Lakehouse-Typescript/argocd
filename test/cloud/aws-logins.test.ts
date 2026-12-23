/**
 * Compares the tokens for EKS clusters with those of the original, for many ways to find the identity.
 *
 * `RECORD=1 node --test test/cloud/aws-logins.test.ts` runs the original again, which takes some minutes because it
 * tries for a minute before it gives up.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { mapConcurrent } from '../../src/async.ts';
import { signedIdentityRequest } from '../../src/cloud/eks-token.ts';
import type { CloudSend } from '../../src/cloud/http.ts';
import { errorMessage } from '../../src/errors.ts';
import { type AwsCase, FAILURES, LOGINS } from './aws-cases.ts';
import { type AwsCall, answerCall, awsCall } from './fake-aws.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const FIXTURE = join(import.meta.dirname, '../fixtures/cloud/aws-logins.json');
/** The port is part of what is signed. */
const PORT = 18_765;
const FAKE = `http://127.0.0.1:${PORT}`;

interface Outcome {
  readonly url?: string;
  readonly error?: string;
  /** What the fake was asked. A failing original asks again and again: then only the first requests. */
  readonly calls: readonly AwsCall[];
}

/** Makes the home directory of a case, and removes it after the work. */
async function withHome<T>(
  { args = [], env = {}, files = {} }: AwsCase,
  work: (args: string[], env: Record<string, string>, home: string) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'aws-home-'));
  const fill = (text: string): string => text.replaceAll('$HOME', home).replaceAll('$FAKE', FAKE);
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(fill(path)), { recursive: true });
      await writeFile(fill(path), fill(content));
      if (content.startsWith('#!')) await chmod(fill(path), 0o755);
    }
    const variables = Object.entries({ PATH: '/usr/bin:/bin', HOME: home, ...env });
    return await work(args.map(fill), Object.fromEntries(variables.map(([k, v]) => [k, fill(v)])), home);
  } finally {
    await rm(home, { recursive: true });
  }
}

const withoutRepetitions = (calls: readonly AwsCall[]): AwsCall[] => {
  const seen = new Set<string>();
  return calls.filter((call) => !seen.has(JSON.stringify(call)) && seen.add(JSON.stringify(call)));
};

function askOriginal(testCase: AwsCase, calls: AwsCall[]): Promise<Outcome> {
  return withHome(testCase, async (args, env, home) => {
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
      const options = { env: { ...env, ARGOCD_BINARY_NAME: 'argocd-k8s-auth' }, timeout: 90_000 };
      execFile(ORIGINAL, ['aws', ...args], options, (_, out, err) => resolve({ stdout: out, stderr: err }));
    });
    if (stdout === '') {
      const { msg } = JSON.parse(stderr) as { msg: string };
      return { error: msg.replaceAll(home, '$HOME'), calls: withoutRepetitions(calls) };
    }
    const { status } = JSON.parse(stdout) as { status: { token: string } };
    const url = Buffer.from(status.token.replace('k8s-aws-v1.', ''), 'base64url').toString();
    return { url, calls: withoutRepetitions(calls) };
  });
}

/** Asks the original. The failures wait at the same time, so what they ask cannot be told apart. */
async function record(): Promise<Record<string, Outcome>> {
  let calls: AwsCall[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    const { method = '', url = '', headers } = request;
    const call = awsCall(method, url, body, headers.authorization);
    calls.push(call);
    const answer = answerCall(call);
    const ttl = headers['x-aws-ec2-metadata-token-ttl-seconds'];
    response.writeHead(answer.status, ttl ? { 'x-aws-ec2-metadata-token-ttl-seconds': ttl } : {});
    response.end(answer.body);
  }).listen(PORT, '127.0.0.1');
  await once(server, 'listening');
  try {
    const outcomes: [string, Outcome][] = [];
    for (const testCase of LOGINS) {
      calls = [];
      outcomes.push([testCase.name, await askOriginal(testCase, calls)]);
    }
    outcomes.push(
      ...(await mapConcurrent(
        FAILURES,
        8,
        async (testCase): Promise<[string, Outcome]> => [testCase.name, await askOriginal(testCase, [])],
      )),
    );
    return Object.fromEntries(outcomes);
  } finally {
    server.close();
  }
}

if (process.env.RECORD) writeFileSync(FIXTURE, `${JSON.stringify(await record(), undefined, 1)}\n`);
const RECORDED = existsSync(FIXTURE)
  ? (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Outcome>)
  : {};

const originalOf = ({ name }: AwsCase): Outcome => {
  const original = RECORDED[name];
  assert.ok(original, 'the original has not been recorded with this case: run the test with RECORD=1');
  return original;
};

/** The options for a case, and the requests that are sent to the fake. */
function optionsOf(args: readonly string[], env: Record<string, string>) {
  const calls: AwsCall[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) flags.set(args[i] ?? '', args[i + 1] ?? '');
  const send: CloudSend = async ({ url, method = 'GET', headers = {}, body = '' }) => {
    assert.ok(url.startsWith(FAKE), `unexpected request to ${url}`);
    const call = awsCall(method, url.slice(FAKE.length), String(body), headers['authorization']);
    calls.push(call);
    const answer = answerCall(call);
    return { status: answer.status, statusText: `${answer.status}`, headers: {}, text: answer.body };
  };
  const options = {
    env,
    send,
    signal: undefined,
    clusterName: flags.get('--cluster-name') ?? '',
    roleArn: flags.get('--role-arn'),
    profile: flags.get('--profile'),
  };
  return { options, calls };
}

describe('the signed URL for EKS is that of the original', () => {
  for (const testCase of LOGINS) {
    it(testCase.name, async () => {
      const { url = '', calls } = originalOf(testCase);
      assert.notEqual(url, '');
      const [, year, month, day, hour, minute, second] =
        /X-Amz-Date=(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(url) ?? [];
      const now = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
      mock.timers.enable({ apis: ['Date'], now });
      try {
        await withHome(testCase, async (args, env) => {
          const { options, calls: ours } = optionsOf(args, env);
          assert.equal(await signedIdentityRequest(options), url);
          assert.deepEqual(ours, calls);
        });
      } finally {
        mock.timers.reset();
      }
    });
  }
});

const NO_CREDENTIALS =
  'error presigning AWS request: operation error STS: GetCallerIdentity, get identity: get credentials: failed to refresh cached credentials';

/** Texts of ours that are different. */
const OTHER_TEXTS: Readonly<Record<string, string>> = {
  'half of a key':
    'error loading AWS configuration: error fetching config from profile, default, partial credentials found for profile default',
  'source without credentials':
    'error loading AWS configuration: failed to load assume role arn:aws:iam::123456789012:role/a, of profile empty, the profile has no credentials',
  'container at a strange address': `${NO_CREDENTIALS}, invalid endpoint host, "192.0.2.1", only loopback/ecs/eks hosts are allowed`,
  'container that is broken': `${NO_CREDENTIALS}, the metadata service answered 500`,
};

describe('without an identity the error is that of the original', () => {
  for (const testCase of FAILURES) {
    it(testCase.name, async () => {
      const { error = '' } = originalOf(testCase);
      assert.notEqual(error, '');
      await withHome(testCase, async (args, env, home) => {
        const { options } = optionsOf(args, env);
        const failure = await signedIdentityRequest(options).then(
          () => 'no error',
          (reason: unknown) => errorMessage(reason).replaceAll(home, '$HOME'),
        );
        const text = error.replace('timeout while trying to get signed aws request: last error: ', '');
        assert.equal(failure, OTHER_TEXTS[testCase.name] ?? text);
      });
    });
  }
});
