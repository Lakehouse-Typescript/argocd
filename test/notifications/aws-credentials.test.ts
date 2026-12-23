/** Where the AWS identity of the controller comes from, with a local server in the place of AWS. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { awsCredentials } from '../../src/notifications/services/aws-credentials.ts';

const KEYS = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', sessionToken: 'session' };
const JSON_KEYS = JSON.stringify({ AccessKeyId: 'AKIAEXAMPLE', SecretAccessKey: 'secret', Token: 'session' });
const XML_KEYS =
  '<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>AKIAEXAMPLE</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>session</SessionToken></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>';

describe('the AWS identity', () => {
  const requests: { line: string; authorization: string | undefined; body: string }[] = [];
  let answer = { status: 200, body: JSON_KEYS };
  let server: Server;
  let url = '';
  let directory = '';

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aws-credentials-'));
    await writeFile(join(directory, 'token'), 'token-of-the-pod\n');
    server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) body += chunk;
      const { authorization } = request.headers;
      requests.push({ line: `${request.method} ${request.url}`, authorization, body });
      response.writeHead(answer.status).end(answer.body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    requests.length = 0;
    answer = { status: 200, body: JSON_KEYS };
  });
  after(async () => {
    server.close();
    await rm(directory, { recursive: true });
  });

  const find = (env: NodeJS.ProcessEnv): ReturnType<typeof awsCredentials> =>
    awsCredentials(env, 'eu-west-1', AbortSignal.timeout(5000));

  it('comes from the environment first', async () => {
    const container = { AWS_CONTAINER_CREDENTIALS_FULL_URI: url };
    const keys = { AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', AWS_SESSION_TOKEN: 'c' };
    const expected = { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c' };
    assert.deepEqual(await find({ ...container, ...keys }), expected);
    assert.equal(requests.length, 0);
  });

  it('comes from the service account', async () => {
    answer.body = XML_KEYS;
    const env = {
      AWS_WEB_IDENTITY_TOKEN_FILE: join(directory, 'token'),
      AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/argocd',
      AWS_ROLE_SESSION_NAME: 'notifications',
      AWS_ENDPOINT_URL_STS: url,
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${url}/not-asked`,
    };
    assert.deepEqual(await find(env), KEYS);
    assert.deepEqual(
      requests.map(({ line, body }) => [line, Object.fromEntries(new URLSearchParams(body))]),
      [
        [
          'POST /',
          {
            Action: 'AssumeRoleWithWebIdentity',
            RoleArn: 'arn:aws:iam::123456789012:role/argocd',
            RoleSessionName: 'notifications',
            Version: '2011-06-15',
            WebIdentityToken: 'token-of-the-pod\n',
          },
        ],
      ],
    );
  });

  it('is missing when the service account may not use the role', async () => {
    answer = {
      status: 403,
      body: '<ErrorResponse><Error><Code>AccessDenied</Code><Message>Not authorized</Message></Error></ErrorResponse>',
    };
    const env = {
      AWS_WEB_IDENTITY_TOKEN_FILE: join(directory, 'token'),
      AWS_ROLE_ARN: 'arn',
      AWS_ENDPOINT_URL: url,
    };
    await assert.rejects(find(env), {
      code: 'UNAUTHENTICATED',
      message:
        'operation error STS: AssumeRoleWithWebIdentity, https response error StatusCode: 403, api error AccessDenied: Not authorized',
    });
  });

  it('comes from the container', async () => {
    const env = {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${url}/v1/credentials`,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: join(directory, 'token'),
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'not this one',
    };
    assert.deepEqual(await find(env), KEYS);
    const { AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: _, ...withoutFile } = env;
    assert.deepEqual(await find(withoutFile), KEYS);
    assert.deepEqual(requests, [
      { line: 'GET /v1/credentials', authorization: 'token-of-the-pod', body: '' },
      { line: 'GET /v1/credentials', authorization: 'not this one', body: '' },
    ]);
  });

  it('is missing when the answer has no keys', async () => {
    const env = { AWS_CONTAINER_CREDENTIALS_FULL_URI: url };
    answer.body = '{}';
    await assert.rejects(find(env), { code: 'UNAUTHENTICATED', message: 'no credentials in the answer' });
    answer = { status: 500, body: 'secret' };
    await assert.rejects(find(env), {
      code: 'UNAUTHENTICATED',
      message: /^the metadata service answered 500/,
    });
  });
});
