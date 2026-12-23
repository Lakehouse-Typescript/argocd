/** Ported from `util/git/creds_test.go`; the servers of the cloud providers are replaced by local ones. */
import assert from 'node:assert/strict';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { Repository } from '../../src/api/types.ts';
import { azureWorkloadIdentityToken } from '../../src/cloud/azure.ts';
import { AskPassServer } from '../../src/git/askpass.ts';
import { credentialContext, gitCredentials, noCredentials, tlsSettingsFor } from '../../src/git/creds.ts';
import { runCommand } from '../../src/git/exec.ts';
import { parseAddress } from '../../src/git/mail-address.ts';
import { parseCommitReferences } from '../../src/git/references.ts';
import { readGoogleCredentials, TokenSource } from '../../src/git/tokens.ts';
import { stringifyJson } from '../../src/json/index.ts';
import { originalAnswers } from '../support/conformance.ts';
import { command, createCertificate, serve, temporaryDirectory } from './support.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

/** Plays the helper when its environment says so. */
const ORIGINAL = '/opt/oracle/bin/argocd';
const store = await AskPassServer.start();
after(() => store.close());
const trust = { tlsDirectory: '/nonexistent', knownHostsFile: '/config/ssh_known_hosts' };
const context = credentialContext({ store, trust });

const credentialsOf = (repo: Partial<Repository>, tokens = context.tokens) =>
  gitCredentials({ repo: 'https://example.com/org/repo.git', ...repo }, { ...context, tokens });

/** The variables of credentials; everything they need is removed after the test. */
async function variablesOf(repo: Partial<Repository>, tokens?: TokenSource): Promise<Record<string, string>> {
  const { variables, close } = await credentialsOf(repo, tokens).environment();
  after(close);
  return variables;
}

/** Asks for user name and password like `git` does. */
async function login(variables: Record<string, string>): Promise<string[]> {
  const ask = (prompt: string): Promise<string> =>
    runCommand(variables['GIT_ASKPASS'] ?? '', [`${prompt} for 'https://example.com': `], {
      env: { PATH: process.env['PATH'], ...variables },
    });
  return [await ask('Username'), await ask('Password')];
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

/** Checks the signature of a JSON web token and returns its claims. */
function claimsOf(token: string): Record<string, unknown> {
  const [header = '', claims = '', signature = ''] = token.split('.');
  const verifier = createVerify('RSA-SHA256').update(`${header}.${claims}`);
  assert.ok(verifier.verify(createPublicKey(privateKey), signature, 'base64url'));
  return JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>;
}

describe('HTTPS', () => {
  test('passes user name and password through the helper', async () => {
    const variables = await variablesOf({ username: 'jane', password: "pa$$ 'word" });
    assert.deepEqual(await login(variables), ['jane', "pa$$ 'word"]);
    assert.ok(!Object.values(variables).some((value) => value.includes('word')));
    assert.deepEqual(await login(await variablesOf({ password: 'token' })), ['x-access-token', 'token']);
  });

  test('forgets the password', async () => {
    const { variables, close } = await credentialsOf({ username: 'jane', password: 'pw' }).environment();
    await close();
    await assert.rejects(login(variables));
  });

  test('serves the helper of the original', { skip: !existsSync(ORIGINAL) }, async () => {
    const variables = await variablesOf({ username: 'jane', password: 'pässword' });
    const ask = (prompt: string, changes = {}): Promise<string> =>
      runCommand(ORIGINAL, [prompt], { env: { PATH: process.env['PATH'], ...variables, ...changes } });
    assert.equal(await ask("Username for 'https://example.com': "), 'jane');
    assert.equal(await ask("Password for 'https://jane@example.com': "), 'pässword');
    await assert.rejects(ask('Username', { ARGOCD_GIT_ASKPASS_NONCE: 'other' }), /unknown nonce/);
  });

  test('sends headers when asked to', async () => {
    const basic = `Basic ${Buffer.from('jane:pw').toString('base64')}`;
    const forced = await variablesOf({ username: 'jane', password: 'pw', forceHttpBasicAuth: true });
    assert.equal(forced['ARGOCD_GIT_AUTH_HEADER'], `Authorization: ${basic}`);
    const usual = credentialsOf({ username: 'jane', password: 'pw' });
    assert.equal(
      (await variablesOf({ username: 'jane', password: 'pw' }))['ARGOCD_GIT_AUTH_HEADER'],
      undefined,
    );
    assert.equal(await usual.authorization(), basic);
    const bearer = await variablesOf({ bearerToken: 'token' });
    assert.equal(bearer['ARGOCD_GIT_BEARER_AUTH_HEADER'], 'Authorization: Bearer token');
    assert.equal(await credentialsOf({ bearerToken: 'token' }).authorization(), 'Bearer token');
  });

  test('writes client certificates to private files', async () => {
    const repo = {
      password: 'a',
      tlsClientCertData: 'cert data',
      tlsClientCertKey: 'key data',
      insecure: true,
    };
    const { variables, close } = await credentialsOf(repo).environment();
    const { GIT_SSL_CERT: cert = '', GIT_SSL_KEY: key = '', GIT_SSL_NO_VERIFY } = variables;
    assert.equal(GIT_SSL_NO_VERIFY, 'true');
    assert.equal(readFileSync(cert, 'utf8'), 'cert data');
    assert.equal(readFileSync(key, 'utf8'), 'key data');
    assert.equal(statSync(key).mode & 0o777, 0o600);
    await close();
    assert.ok(!existsSync(cert) && !existsSync(key));
    const { clientCertificate } = credentialsOf(repo);
    const settings = await tlsSettingsFor(
      'https://example.com',
      { insecure: true, clientCertificate },
      trust,
    );
    assert.deepEqual(settings, { insecure: true, ca: undefined, cert: 'cert data', key: 'key data' });
  });

  test('are not needed for public repositories', () => {
    assert.equal(credentialsOf({}), noCredentials);
    assert.equal(credentialsOf({ username: 'only a name' }), noCredentials);
  });
});

describe('SSH', () => {
  test('writes the key to a private file', async () => {
    for (const insecure of [true, false]) {
      const { variables, close } = await credentialsOf({ sshPrivateKey: 'key', insecure }).environment();
      const { GIT_SSH_COMMAND: ssh = '' } = variables;
      const file = / -i (\S+) /.exec(ssh)?.[1] ?? '';
      assert.equal(readFileSync(file, 'utf8'), 'key\n');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const options = insecure
        ? '-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null'
        : '-o StrictHostKeyChecking=yes -o UserKnownHostsFile=/config/ssh_known_hosts';
      assert.equal(ssh, `ssh -i ${file} ${options}`);
      await close();
      assert.ok(!existsSync(file));
    }
  });

  test('connects through SOCKS5 proxies', async () => {
    const programs = temporaryDirectory();
    const proxy = 'socks5://user:p%40ss@127.0.0.1:1080';
    const variables = await variablesOf({ sshPrivateKey: 'key', proxy });
    assert.equal(variables['SOCKS5_USER'], 'user');
    assert.equal(variables['SOCKS5_PASSWD'], 'p@ss');
    // Stands in for ssh: runs the proxy command as ssh does, with a shell.
    const ssh = `#!/bin/sh
for option; do case "$option" in ProxyCommand=*) command=\${option#ProxyCommand=} ;; esac; done
exec sh -c "$(echo "$command" | sed 's/%h/git.example.com/; s/%p/2222/')"
`;
    writeFileSync(join(programs, 'ssh'), ssh);
    writeFileSync(join(programs, 'connect-proxy'), `#!/bin/sh\necho "$@" > ${programs}/arguments\nexit 1\n`);
    for (const name of ['ssh', 'connect-proxy']) chmodSync(join(programs, name), 0o755);
    const env = { ...variables, PATH: `${programs}:${process.env['PATH']}` };
    assert.throws(() =>
      command('/', 'git', ['ls-remote', 'ssh://git@git.example.com:2222/org/repo.git'], { env }),
    );
    assert.equal(
      readFileSync(join(programs, 'arguments'), 'utf8'),
      '-5 -S 127.0.0.1:1080 git.example.com 2222\n',
    );
  });

  test('ignores dangerous proxies', async () => {
    for (const proxy of [':invalid', "socks5://evil'$(id>/tmp/PWNED)'host:1080", 'http://proxy:80']) {
      const { GIT_SSH_COMMAND = '' } = await variablesOf({ sshPrivateKey: 'key', proxy });
      assert.doesNotMatch(GIT_SSH_COMMAND, /ProxyCommand|PWNED/);
    }
  });
});

describe('GitHub Apps', () => {
  const app = { githubAppPrivateKey: pem, githubAppID: 12345 };

  test('find their installation and share tokens', async () => {
    const paths: string[] = [];
    let tokens = 0;
    const url = await serve((request, response) => {
      paths.push(`${request.method} ${request.url}`);
      const claims = claimsOf(request.headers.authorization?.replace('Bearer ', '') ?? '');
      assert.equal(claims['iss'], '12345');
      if (request.url?.endsWith('/users/test-user/installation')) response.end('{"id": 44444}');
      else if (request.url?.endsWith('/access_tokens')) {
        const expires = new Date(Date.now() + (++tokens === 1 ? 30_000 : 3_600_000)).toISOString();
        response.writeHead(201).end(JSON.stringify({ token: `token-${tokens}`, expires_at: expires }));
      } else response.writeHead(404).end();
    });
    const source = new TokenSource();
    const repo = { ...app, repo: 'https://git.example.com/test-user/a.git', githubAppEnterpriseBaseUrl: url };
    const credentials = credentialsOf(repo, source);
    const authorization = (token: string): string =>
      `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    // The first token expires within a minute, so it is not used again.
    const found = await Promise.all([credentials.authorization(), credentials.authorization()]);
    assert.deepEqual(found, [authorization('token-1'), authorization('token-1')]);
    assert.equal(await credentials.authorization(), authorization('token-2'));
    assert.deepEqual(await login(await variablesOf(repo, source)), ['x-access-token', 'token-2']);
    assert.deepEqual(paths, [
      'GET /api/v3/orgs/test-user/installation',
      'GET /api/v3/users/test-user/installation',
      'POST /app/installations/44444/access_tokens',
      'POST /app/installations/44444/access_tokens',
    ]);
  });

  test('explain failures', async () => {
    let status = 403;
    const paths: (string | undefined)[] = [];
    const url = await serve((request, response) => {
      paths.push(request.url);
      response.writeHead(status).end('{"message": "no access"}');
    });
    const repo = { ...app, githubAppEnterpriseBaseUrl: url };
    await assert.rejects(credentialsOf(repo).authorization(), (error: Error) => {
      assert.match(error.message, /failed to discover GitHub App installation ID for organization org: /);
      assert.match(error.message, /403 no access/);
      return true;
    });
    assert.deepEqual(paths, ['/api/v3/orgs/org/installation']);
    status = 404;
    await assert.rejects(credentialsOf(repo).authorization(), /installation not found for org: org/);
    const installed = { ...repo, githubAppInstallationID: 1 };
    await assert.rejects(
      credentialsOf(installed).authorization(),
      /received non 2xx response status "404 Not Found"/,
    );
    await assert.rejects(
      credentialsOf({ ...installed, githubAppPrivateKey: 'secret-key' }).authorization(),
      (error: Error) => {
        assert.match(error.message, /could not parse private key/);
        assert.doesNotMatch(error.message, /secret-key/);
        return true;
      },
    );
    const closed = { ...installed, githubAppEnterpriseBaseUrl: 'http://127.0.0.1:1' };
    await assert.rejects(credentialsOf(closed).authorization(), /connection refused/);
  });

  test('know who makes commits', async () => {
    const url = await serve((request, response) => {
      const answers: Record<string, string> = {
        '/app': '{"slug": "my-app"}',
        '/app/installations/7/access_tokens': `{"token": "t", "expires_at": "2099-01-01T00:00:00Z"}`,
        '/users/my-app%5Bbot%5D': '{"login": "my-app[bot]", "id": 99}',
      };
      const answer = answers[request.url ?? ''];
      response.writeHead(answer ? 200 : 404).end(answer);
    });
    const repo = { ...app, githubAppInstallationID: 7, githubAppEnterpriseBaseUrl: url };
    assert.deepEqual(await credentialsOf(repo).userInfo(), {
      name: 'my-app[bot]',
      email: '99+my-app[bot]@users.noreply.github.com',
    });
  });

  test('stop waiting at the time limit or when the caller gives up', async () => {
    const url = await serve(() => {});
    const repo = { ...app, githubAppInstallationID: 1, githubAppEnterpriseBaseUrl: url };
    const source = new TokenSource({ env: { ARGOCD_GIT_REQUEST_TIMEOUT: '100ms' } });
    await assert.rejects(credentialsOf(repo, source).authorization(), { code: 'TIMEOUT' });
    const signal = AbortSignal.timeout(20);
    await assert.rejects(credentialsOf(repo, source).authorization(signal), { code: 'ABORTED' });
  });
});

describe('Google Cloud', () => {
  test('exchanges the key of the service account', async () => {
    let requests = 0;
    let claims: Record<string, unknown> = {};
    const url = await serve(async (request, response) => {
      requests++;
      const form = new URLSearchParams(await bodyOf(request));
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      claims = claimsOf(form.get('assertion') ?? '');
      response.end('{"access_token": "gcp-token", "expires_in": 3600}');
    });
    const account = 'argocd@project.iam.gserviceaccount.example.com';
    const gcpServiceAccountKey = JSON.stringify({
      type: 'service_account',
      private_key: pem,
      private_key_id: 'id',
      client_email: account,
      token_uri: url,
    });
    const source = new TokenSource();
    const credentials = credentialsOf({ gcpServiceAccountKey }, source);
    const expected = `Basic ${Buffer.from(`${account}:gcp-token`).toString('base64')}`;
    assert.equal(await credentials.authorization(), expected);
    assert.equal(await credentials.authorization(), expected);
    assert.deepEqual(await login(await variablesOf({ gcpServiceAccountKey }, source)), [
      account,
      'gcp-token',
    ]);
    assert.equal(requests, 1);
    assert.equal(claims['iss'], account);
    assert.equal(claims['aud'], url);
    assert.equal(claims['scope'], 'https://www.googleapis.com/auth/cloud-platform');
  });

  test('explains failures', async () => {
    const url = await serve((_, response) => {
      response.writeHead(400).end('{"error": "invalid_grant", "error_description": "bad key"}');
    });
    const key = { type: 'authorized_user', refresh_token: 'secret', token_uri: url };
    const credentials = credentialsOf({ gcpServiceAccountKey: JSON.stringify(key) });
    await assert.rejects(credentials.authorization(), /oauth2: "invalid_grant" "bad key"/);
    for (const text of ['{"type": "service_account",', '{}', '[]', '{"type": 1}']) {
      assert.throws(() => readGoogleCredentials(text), { code: 'INVALID_ARGUMENT' });
    }
  });
});

describe('Azure', () => {
  test('uses the token of the workload identity until it expires', async () => {
    let requests = 0;
    const azureTokenProvider = async (scope: string) => {
      assert.equal(scope, '499b84ac-1321-427f-aa17-267ca6975798/.default');
      return { token: `token-${++requests}`, expiresAt: Date.now() + (requests === 1 ? 240_000 : 3_600_000) };
    };
    const source = new TokenSource({ azureTokenProvider });
    const credentials = credentialsOf({ useAzureWorkloadIdentity: true }, source);
    assert.equal(await credentials.authorization(), 'Bearer token-1');
    assert.equal(await credentials.authorization(), 'Bearer token-2');
    const variables = await variablesOf({ useAzureWorkloadIdentity: true }, source);
    assert.equal(variables['ARGOCD_GIT_BEARER_AUTH_HEADER'], 'Authorization: Bearer token-2');
    assert.deepEqual(await credentials.userInfo(), {
      name: '00000000-0000-0000-0000-000000000000',
      email: '',
    });
  });

  test('exchanges the token of the pod', async () => {
    const url = await serve(async (request, response) => {
      const form = new URLSearchParams(await bodyOf(request));
      const isKnown =
        request.url === '/tenant/oauth2/v2.0/token' && form.get('client_assertion') === 'pod-token';
      response.writeHead(isKnown ? 200 : 401).end('{"access_token": "azure", "expires_in": 60}');
    });
    const file = join(temporaryDirectory(), 'token');
    writeFileSync(file, 'pod-token\n');
    const env = {
      AZURE_TENANT_ID: 'tenant',
      AZURE_CLIENT_ID: 'client',
      AZURE_FEDERATED_TOKEN_FILE: file,
      AZURE_AUTHORITY_HOST: `${url}/`,
    };
    assert.equal((await azureWorkloadIdentityToken(env, 'scope')).token, 'azure');
    await assert.rejects(azureWorkloadIdentityToken({}, 'scope'), { code: 'CONFIG_INVALID' });
  });

  test('uses service principals', async () => {
    const url = await serve(async (request, response) => {
      const form = new URLSearchParams(await bodyOf(request));
      response.end(JSON.stringify({ access_token: `${form.get('client_id')}-${form.get('client_secret')}` }));
    });
    const credentials = credentialsOf({
      azureServicePrincipalClientId: 'id',
      azureServicePrincipalClientSecret: 'secret',
      azureServicePrincipalTenantId: 'tenant',
      azureActiveDirectoryEndpoint: url,
    });
    assert.equal(await credentials.authorization(), 'Bearer id-secret');
  });
});

describe('Azure container registries', () => {
  /** Asks for the password of a registry whose server answers like this. */
  const password = async (answers: {
    challenge?: string;
    status?: number;
    token?: string;
    exchangeStatus?: number;
  }): Promise<{ first: string; second: string; exchanges: string[] }> => {
    const { challenge, status = 401, token = '', exchangeStatus = 200 } = answers;
    const exchanges: string[] = [];
    const url = await serve(
      async (request, response) => {
        if (request.url === '/v2/') {
          const realm = `https://${request.headers.host}/anything`;
          const header = challenge?.replace('REALM', realm);
          response.writeHead(status, header === undefined ? {} : { 'www-authenticate': header }).end();
          return;
        }
        exchanges.push(`${request.url} ${await bodyOf(request)}`);
        response.writeHead(exchangeStatus).end(token);
      },
      { tls: createCertificate('localhost') },
    );
    const azureTokenProvider = async (scope: string) => {
      assert.equal(scope, 'https://management.core.windows.net/.default');
      return { token: 'azure', expiresAt: Date.now() + 3_600_000 };
    };
    const source = new TokenSource({ azureTokenProvider, env: {} });
    const ask = (): Promise<string> => source.azureContainerRegistry(new URL(url).host, { insecure: true });
    return { first: await ask(), second: await ask(), exchanges };
  };
  const bearer = 'Bearer realm="REALM",service="registry.example.com"';
  const tokenFor = (seconds: number, name: string): string => {
    const claims = { exp: Math.floor(Date.now() / 1000) + seconds, name };
    const part = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `{"refresh_token": "e30.${part}.x"}`;
  };

  test('exchange a token, which is used until it expires', async () => {
    const long = await password({ challenge: bearer, token: tokenFor(3600, 'long') });
    assert.equal(long.first, long.second);
    assert.deepEqual(long.exchanges, [
      '/oauth2/exchange grant_type=access_token&service=registry.example.com&access_token=azure',
    ]);
    const short = await password({ challenge: bearer, token: tokenFor(60, 'short') });
    assert.equal(short.exchanges.length, 2);
  });

  test('explain failures', async () => {
    const cases: [Parameters<typeof password>[0], RegExp][] = [
      [{ status: 200 }, /registry '127\.0\.0\.1:\d+' did not issue a challenge/],
      [{ challenge: 'Basic realm="example"' }, /does not allow 'Bearer' authentication, got 'Basic'/],
      [{ challenge: 'Bearer realm="example"' }, /service parameter not found in challenge/],
      [{ challenge: 'Bearer service="example"' }, /realm parameter not found in challenge/],
      [{ challenge: bearer.replace('REALM', 'http://127.0.0.1:1/') }, /realm of the registry is not secure/],
      [{ challenge: bearer, exchangeStatus: 400 }, /failed to get refresh token: 400/],
      [{ challenge: bearer, token: '{"refresh_token":' }, /failed to get Azure access token after challenge/],
    ];
    for (const [answers, expected] of cases) await assert.rejects(password(answers), expected);
  });
});

test('commit references', () => {
  const trailer = (key: string, value: string): string => `Argocd-reference-commit-${key}: ${value}`;
  const texts = [
    '',
    'This is a commit message without trailers.',
    [
      trailer('repourl', '% invalid %'),
      trailer('date', 'invalid-date'),
      trailer('sha', 'xyz123'),
      trailer('body', "this isn't json"),
      trailer('author', '% not email %'),
      'Argocd-reference-commit-bogus:',
    ].join('\n'),
    trailer('unknown', 'foobar'),
    [trailer('sha', 'abc123'), trailer('date', 'x'), 'Signed-off-by: a'].join('\n'),
    [trailer('repourl', 'https://example.com/a.git'), trailer('repourl', 'https://example.com/b.git')].join(
      '\n',
    ),
    [trailer('subject', 'Fix bug'), trailer('body', '"Fix bug\\n\\nSome: trailer"')].join('\r\n'),
    ...[
      '2024-01-02T03:04:05Z',
      '2024-01-02T03:04:05+00:00',
      '2024-01-02T03:04:05.123456789-07:00',
      '2024-01-02T3:04:05Z',
      '2024-02-30T03:04:05Z',
      '2024-01-02T24:04:05Z',
      '2024-01-02 03:04:05Z',
      '2024-01-02T03:04:05+25:00',
    ].map((date) => trailer('date', date)),
    ...['null', '1', '"a"x', '"\\ud83d\\ude00"', ''].map((body) => trailer('body', body)),
    ...[
      'John Doe <john.doe@example.com>',
      'john.doe@example.com',
      '<john@example.com>',
      '"Doe, John" <john@example.com>',
      'Doe, John <john@example.com>',
      'John (the best) Doe <john@example.com> (comment)',
      'john@example.com (John (Johnny) Doe)',
      'John Q. Doe <john@example.com>',
      'Zoë Müller <zoe@example.com>',
      'Zoë "Zed" Müller <zoe@example.com>',
      'Zoë (Z) <zoe@example.com>',
      '"Zoë: M" <zoe@example.com>',
      `${'Ω'.repeat(40)} <omega@example.com>`,
      `"${'Ω,'.repeat(40)}" <omega@example.com>`,
      '=?utf-8?q?J=C3=B6rg_Doe?= <joerg@example.com>',
      '=?ISO-8859-1?B?SvZyZw==?= =?utf-8?q?Doe?= X <joerg@example.com>',
      '=?koi8-r?q?a?= <a@example.com>',
      '=?utf-8?x?a?= <a@example.com>',
      '"with space"@example.com',
      '"a\\"b\\\\c"@example.com',
      '"" <a@example.com>',
      'a@[127.0.0.1]',
      'a@[IPv6:::1]',
      'a@[::1]',
      'a@[300.0.0.1]',
      '.a@example.com',
      'a..b@example.com',
      'a.@example.com',
      'a@example.com.',
      'a@',
      '@example.com',
      'a',
      'A <a@example.com',
      'A <a@example.com> b',
      'a@example.com, b@example.com',
      'Group: a@example.com;',
      'Group: a@example.com, b@example.com;',
      'Group:;',
      'renovate[bot] <bot@example.com>',
      'dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>',
      "O'Neil <a@example.com>",
      ' A   B  <a@example.com>',
      'A\tB <a@example.com>',
      '🚀 <a@example.com>',
    ].map((author) => trailer('author', author)),
  ];
  const answers = originalAnswers(
    'git/references',
    texts.map((p) => ({ op: 'git.references', p })),
    '/opt/oracle/bin/oracle-repo',
  );
  for (const [index, text] of texts.entries()) {
    // The original shows a missing author as `<@>`; here the field is left out.
    const expected = stringifyJson(answers[index]?.result).replace(/"author":"\\u003c@\\u003e",?/, '');
    assert.equal(stringifyJson(parseCommitReferences(text)), expected, text);
  }
  assert.throws(() => parseAddress(''), /no address/);
});
