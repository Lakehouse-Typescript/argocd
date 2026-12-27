/** Connections to SCM providers: certificates, limits, metrics, and the logins of GitHub Apps and AWS. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PullRequestGenerator, SCMProviderGenerator } from '../../src/api/types.ts';
import { pullRequestGenerator } from '../../src/applicationset/generators/pull-request.ts';
import { scmProviderGenerator } from '../../src/applicationset/generators/scm-provider.ts';
import type { GeneratorContext } from '../../src/applicationset/generators/types.ts';
import { gitHubMetrics } from '../../src/applicationset/metrics/github.ts';
import { decode } from '../../src/applicationset/schema.ts';
import { AwsClient } from '../../src/applicationset/scm/aws.ts';
import { ApiClient, allPages, answerJson } from '../../src/applicationset/scm/http.ts';
import type { ScmSettings } from '../../src/applicationset/scm/settings.ts';
import { signRequest } from '../../src/cloud/aws-signature.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { MetricsRegistry } from '../../src/metrics/registry.ts';
import { createCertificate, serve, temporaryDirectory } from '../git/support.ts';
import { MockServer, type Route } from './mock-server.ts';
import { appSet, configMap, secret } from './scenarios.ts';
import { World } from './world.ts';

/** Runs something with the context of an ApplicationSet. */
async function withContext<T>(
  objects: KubernetesObject[],
  scm: Partial<ScmSettings>,
  use: (context: GeneratorContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const world = await World.start({ objects, steps: [] });
  try {
    const services = await world.services();
    const set = decode(appSet({ generators: [] }), 'ApplicationSet');
    return await use({ ...services, scm: { ...services.scm, ...scm }, appSet: set, signal });
  } finally {
    await world.close();
  }
}

const pullRequests =
  (spec: PullRequestGenerator) =>
  async (context: GeneratorContext): Promise<unknown[]> =>
    (await pullRequestGenerator.generate(spec, context)).map((params) => params['title']);

// -----------------------------------------------------------------------------------------------------------------
// Certificates

const { cert, key } = createCertificate('localhost');
const server = await serve(
  (_, response) => {
    const pull = { iid: 1, title: 'one', source_branch: 'x', target_branch: 'y', sha: 'z' };
    response.end(JSON.stringify([{ ...pull, author: { username: 'alice' }, labels: [] }]));
  },
  { tls: { cert, key } },
);
const api = server.replace('127.0.0.1', 'localhost');

const gitLab = (rest: object = {}): PullRequestGenerator => ({
  gitlab: { api, project: '1', pullRequestState: '', ...rest },
});
const caRef = { configMapName: 'ca', key: 'cert' };
const file = (content: string): string => {
  const path = join(temporaryDirectory(), 'ca.pem');
  writeFileSync(path, content);
  return path;
};

test('an unknown certificate is refused', async () => {
  await assert.rejects(withContext([], {}, pullRequests(gitLab())), /certificate/);
});

test('an unknown certificate is fine for `insecure`', async () => {
  assert.deepEqual(await withContext([], {}, pullRequests(gitLab({ insecure: true }))), ['one']);
});

test('a certificate from a config map', async () => {
  const run = pullRequests(gitLab({ caRef }));
  assert.deepEqual(await withContext([configMap('ca', { cert })], {}, run), ['one']);
  await assert.rejects(withContext([], {}, run), {
    code: 'NOT_FOUND',
    message:
      'failed to select pull request service provider: error fetching CA certificates from ConfigMap: configmaps "ca" not found',
  });
  await assert.rejects(withContext([configMap('ca', { cert: 'nonsense' })], {}, run), /certificate/);
});

test('certificates from the file of the controller', async () => {
  const other = createCertificate('other.example.com').cert;
  const run = pullRequests(gitLab());
  assert.deepEqual(await withContext([], { rootCaPath: file(cert) }, run), ['one']);
  assert.deepEqual(await withContext([], { rootCaPath: file(`${other}${cert}`) }, run), ['one']);
  await assert.rejects(withContext([], { rootCaPath: file(other) }, run), /certificate/);
  await assert.rejects(withContext([], { rootCaPath: '/does/not/exist' }, run), /certificate/);
});

test('certificates from both', async () => {
  const objects = [configMap('ca', { cert: createCertificate('other.example.com').cert })];
  const run = pullRequests(gitLab({ caRef }));
  assert.deepEqual(await withContext(objects, { rootCaPath: file(cert) }, run), ['one']);
});

// -----------------------------------------------------------------------------------------------------------------
// Limits

/** Runs something with a server that has fixed answers. */
async function withServer<T>(routes: Route[], use: (server: MockServer) => Promise<T>): Promise<T> {
  const server = await MockServer.start(routes);
  try {
    return await use(server);
  } finally {
    await server.close();
  }
}

test('a run can be aborted', async () => {
  const url = await serve(() => {});
  const stop = new AbortController();
  const client = new ApiClient({ baseUrl: `${url}/`, signal: stop.signal });
  const request = client.get('x');
  await sleep(20);
  stop.abort(new Error('enough'));
  await assert.rejects(request);
});

test('a server that does not answer is given up', async () => {
  const client = new ApiClient({ baseUrl: await serve(() => {}), signal: undefined });
  await assert.rejects(client.get('x', {}, { timeoutMs: 30 }));
});

test('stops a cursor cycle before requesting a page twice', async () => {
  let count = 0;
  await assert.rejects(
    allPages(async () => ({ items: [], next: ++count % 2 })),
    /repeated a page cursor/,
  );
  assert.equal(count, 3);
});

test('endless lists are given up', async () => {
  let count = 0;
  await assert.rejects(allPages(async () => ({ items: [++count], next: count })));
  assert.equal(count, 10_000);
});

test('the link to the next page cannot send the token to another host', async () => {
  const pull = {
    number: 1,
    title: 'one',
    head: { ref: 'x', sha: 'y' },
    base: { ref: 'z' },
    user: { login: 'a' },
  };
  const other = await MockServer.start([]);
  const path = '/api/v3/repos/example/guestbook/pulls';
  const next = { Link: `<${other.url}${path}?page=2>; rel="next"` };
  const routes: Route[] = [
    { path: `${path}?per_page=100`, body: JSON.stringify([pull]), headers: next },
    { path: `${path}?page=2&per_page=100`, body: '[]' },
  ];
  await withServer(routes, async (server) => {
    const spec = { github: { api: server.url, owner: 'example', repo: 'guestbook' } };
    assert.deepEqual(await withContext([], {}, pullRequests(spec)), ['one']);
    assert.equal(server.requests.length, 2);
  });
  assert.deepEqual(other.requests, []);
  await other.close();
});

test('answers that are not JSON', () => {
  const answer = (text: string) => ({
    method: 'GET',
    url: '',
    status: 200,
    statusText: '',
    headers: {},
    text,
  });
  assert.throws(() => answerJson(answer('')), { message: 'unexpected end of JSON input' });
  assert.throws(() => answerJson(answer(''), { isStream: true }), { message: 'EOF' });
  assert.throws(() => answerJson(answer('{"a": '), { isStream: true }), { message: 'unexpected EOF' });
  assert.throws(() => answerJson(answer('<html>')), {
    message: "invalid character '<' looking for beginning of value",
  });
});

// -----------------------------------------------------------------------------------------------------------------
// GitHub

const OPEN = '/api/v3/repos/example/guestbook/pulls';

test('metrics about the requests to GitHub', async () => {
  const registry = new MetricsRegistry();
  const limits = {
    'X-RateLimit-Limit': '5000',
    'X-RateLimit-Remaining': '4999',
    'X-RateLimit-Used': '1',
    'X-RateLimit-Reset': '1700000060',
    'X-RateLimit-Resource': 'core',
  };
  await withServer([{ path: OPEN, body: '[]', headers: limits }], async (server) => {
    const spec = { github: { api: server.url, owner: 'example', repo: 'guestbook' } };
    const metrics = gitHubMetrics(registry, () => 1_700_000_000_500);
    await withContext([], { gitHubMetrics: metrics }, pullRequests(spec));
  });
  const text = await registry.render();
  const labels = `appset_name="guestbook",appset_namespace="argocd",endpoint="${OPEN}"`;
  const lines = text.split('\n').filter((line) => /^argocd_github_api_(requests|rate)/.test(line));
  assert.deepEqual(lines.sort(), [
    `argocd_github_api_rate_limit_limit{${labels},resource="core"} 5000`,
    `argocd_github_api_rate_limit_remaining{${labels},resource="core"} 4999`,
    `argocd_github_api_rate_limit_reset_seconds{${labels},resource="core"} 60`,
    `argocd_github_api_rate_limit_used{${labels},resource="core"} 1`,
    `argocd_github_api_requests_total{${labels},method="GET",status="200"} 1`,
  ]);
  assert.match(text, /argocd_github_api_request_duration_seconds_count\{[^}]*\} 1/);
});

test('a request without an answer has no rate limit', async () => {
  const registry = new MetricsRegistry();
  const server = await MockServer.start([]);
  await server.close();
  const spec = { github: { api: server.url, owner: 'example', repo: 'guestbook' } };
  await assert.rejects(withContext([], { gitHubMetrics: gitHubMetrics(registry) }, pullRequests(spec)));
  const text = await registry.render();
  assert.match(text, /argocd_github_api_requests_total\{[^}]*status="0"\} 1/);
  assert.doesNotMatch(text, /argocd_github_api_rate_limit_\w+\{/);
});

const app = (server: string, rest: Record<string, string> = {}): KubernetesObject =>
  secret('app', {
    githubAppID: '1',
    githubAppInstallationID: '2',
    githubAppEnterpriseBaseUrl: server,
    githubAppPrivateKey: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    ...rest,
  });
const APP_PULLS = pullRequests({ github: { owner: 'example', repo: 'guestbook', appSecretName: 'app' } });

test('a GitHub App that cannot log in says why, without its key', async () => {
  const refused = { method: 'POST', path: '/app/installations/2/access_tokens', status: 401 };
  await withServer([refused], async (server) => {
    await assert.rejects(withContext([app(server.url)], {}, APP_PULLS), {
      message: `failed to select pull request service provider: failed to create GitHub app installation transport: could not refresh installation id 2's token: received non 2xx response status "401 Unauthorized" when fetching ${server.url}/app/installations/2/access_tokens`,
    });
    const nowhere = app(server.url, { githubAppInstallationID: '0' });
    await assert.rejects(
      withContext([nowhere], {}, APP_PULLS),
      /is installed for this organization: installation not found for org: example$/,
    );
    const wrong = app(server.url, { githubAppPrivateKey: 'SENSITIVE' });
    await assert.rejects(withContext([wrong], {}, APP_PULLS), (error: Error) => {
      assert.match(error.message, /could not parse private key/);
      assert.doesNotMatch(error.message, /SENSITIVE/);
      return true;
    });
  });
});

// -----------------------------------------------------------------------------------------------------------------
// AWS

const KEYS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };

test('signatures are those of the test suite of AWS', () => {
  const signed = signRequest(
    new URL('https://example.amazonaws.com/'),
    { 'content-type': 'application/x-www-form-urlencoded' },
    'Param1=value1',
    KEYS,
    { region: 'us-east-1', service: 'service', date: new Date('2015-08-30T12:36:00Z') },
  );
  assert.equal(
    signed['authorization'],
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a',
  );
  assert.equal(signed['x-amz-date'], '20150830T123600Z');
});

const SERVICE = { name: 'codecommit', label: 'CodeCommit', target: 'CodeCommit_20150413' };
const ROLE = 'arn:aws:iam::123456789012:role/guestbook';
const credentialsXml = `<AssumeRoleResponse><AssumeRoleResult><Credentials>
  <AccessKeyId>temporary</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>session</SessionToken>
</Credentials></AssumeRoleResult></AssumeRoleResponse>`;

test('a role is assumed with the keys of the environment', async () => {
  const routes: Route[] = [
    { method: 'POST', path: '/sts', body: credentialsXml },
    { method: 'AWS:ListRepositories', body: '{"repositories":[]}' },
  ];
  await withServer(routes, async (server) => {
    const env = {
      AWS_ACCESS_KEY_ID: KEYS.accessKeyId,
      AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey,
      AWS_REGION: 'eu-west-1',
      AWS_ENDPOINT_URL: server.url,
      AWS_ENDPOINT_URL_STS: `${server.url}/sts`,
    };
    const client = new AwsClient({ role: ROLE, env, signal: undefined });
    const calls = [1, 2].map(() => client.call(SERVICE, 'ListRepositories', {}));
    assert.deepEqual(await Promise.all(calls), [{ repositories: [] }, { repositories: [] }]);
    const [login = '', ...others] = server.requests;
    assert.match(
      login,
      /^POST \/sts Action=AssumeRole&RoleArn=arn%3Aaws%3Aiam%3A%3A123456789012%3Arole%2Fguestbook&/,
    );
    assert.equal(others.length, 2);
  });
});

test('the token of a pod is exchanged for keys', async () => {
  const body = credentialsXml.replaceAll('AssumeRole', 'AssumeRoleWithWebIdentity');
  await withServer([{ method: 'POST', path: '/', body }], async (server) => {
    const env = {
      AWS_WEB_IDENTITY_TOKEN_FILE: file('pod-token'),
      AWS_ROLE_ARN: ROLE,
      AWS_ROLE_SESSION_NAME: 'guestbook',
      AWS_REGION: 'eu-west-1',
      AWS_ENDPOINT_URL: server.url,
    };
    // There is no answer to this call, but the login works.
    await new AwsClient({ env, signal: undefined }).call(SERVICE, 'ListRepositories', {}).catch(() => {});
    assert.equal(
      server.requests[0],
      `POST / Action=AssumeRoleWithWebIdentity&RoleArn=${encodeURIComponent(ROLE)}&RoleSessionName=guestbook&WebIdentityToken=pod-token&Version=2011-06-15`,
    );
  });
});

test('keys from the metadata service of a container', async () => {
  const keys = { AccessKeyId: 'a', SecretAccessKey: 'b', Token: 'c' };
  const routes: Route[] = [
    { path: '/keys', body: JSON.stringify(keys) },
    { method: 'AWS:ListRepositories', body: '{}' },
  ];
  await withServer(routes, async (server) => {
    const env = {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${server.url}/keys`,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'pod-token',
      AWS_REGION: 'eu-west-1',
      AWS_ENDPOINT_URL: server.url,
    };
    await new AwsClient({ env, signal: undefined }).call(SERVICE, 'ListRepositories', {});
    assert.equal(server.requests[0], 'GET /keys Authorization=pod-token');
  });
});

test('AWS that is overloaded is asked again, a refusal is final', async () => {
  const answer = (type: string, status: number): Route[] => [
    { method: 'AWS:ListRepositories', status, body: JSON.stringify({ __type: type, message: 'no' }) },
  ];
  const ask = (server: MockServer): Promise<unknown[]> => {
    const env = {
      AWS_ACCESS_KEY_ID: 'a',
      AWS_SECRET_ACCESS_KEY: 'SENSITIVE',
      AWS_REGION: 'eu-west-1',
      AWS_ENDPOINT_URL: server.url,
    };
    const spec: SCMProviderGenerator = { awsCodeCommit: {} };
    return withContext([], { env }, (context) => scmProviderGenerator.generate(spec, context));
  };
  await withServer(answer('ThrottlingException', 400), async (server) => {
    await assert.rejects(ask(server), /ThrottlingException: no/);
    assert.equal(server.requests.length, 3);
  });
  await withServer(answer('AccessDeniedException', 400), async (server) => {
    await assert.rejects(ask(server), (error: Error) => {
      assert.match(error.message, /AccessDeniedException: no/);
      assert.doesNotMatch(error.message, /SENSITIVE/);
      return true;
    });
    assert.equal(server.requests.length, 1);
  });
});
