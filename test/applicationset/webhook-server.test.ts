/** Matching of URLs and revisions, with the test tables of the original, and the limits of the webhook server. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import type { ApplicationSet } from '../../src/api/types.ts';
import type { GeneratorServices } from '../../src/applicationset/generators/index.ts';
import { decode } from '../../src/applicationset/schema.ts';
import {
  WebhookHandler,
  type WebhookHandlerOptions,
  WebhookServer,
} from '../../src/applicationset/webhook.ts';
import { parseRevision } from '../../src/applicationset/webhook-events.ts';
import { isBranchTouched } from '../../src/applicationset/webhook-generators.ts';
import {
  apiUrlTest,
  isRevisionWanted,
  normalizeOciUrl,
  repositoryUrlTest,
} from '../../src/applicationset/webhook-targets.ts';
import { ArgoError } from '../../src/errors.ts';
import type { Logger } from '../../src/log.ts';
import { appSet } from './scenarios.ts';

const REPO = 'https://example.com/org/repo';

test('repository URLs', () => {
  const cases: [expected: boolean, page: string, url: string][] = [
    [false, 'https://example.com/org/a..d', 'https://example.com/org/abcd'],
    [false, 'https://an.example.com/org/repo', 'https://an-example.com/org/repo'],
    [true, REPO, REPO],
    [false, REPO, 'https://example.com/org/repo-2'],
    [true, REPO, 'https://example.com/org/repo.git'],
    [true, REPO, 'git@example.com:org/repo'],
    [true, REPO, 'user@example.com:org/repo'],
    [true, REPO, 'ssh://git@example.com/org/repo'],
    [true, REPO, 'ssh://git@example.com:22/org/repo'],
    [true, 'https://example.com:443/org/repo', 'ssh://git@example.com:22/org/repo'],
    [true, 'https://example.com:443/org/repo', 'ssh://git@ssh.example.com:443/org/repo'],
    [true, 'https://example.com:443/org/repo', 'ssh://git@altssh.example.com:443/org/repo'],
    [false, 'https://example.com:443/org/repo', 'ssh://git@unknown.example.com:443/org/repo'],
    [true, REPO, 'ssh://user-name@example.com/org/repo'],
    [false, REPO, 'ssh://-user-name@example.com/org/repo'],
    [true, 'https://example.com:443/org/repo', 'GIT@EXAMPLE.COM:22:ORG/REPO'],
    [true, 'https://example.com/org/repo%20', 'https://example.com/org/repo%20'],
    [true, 'https://user@example.com/org/repo', 'http://example.com/org/repo'],
    [true, 'https://user@example.com/org/repo', REPO],
    [true, 'http://example.com/org/repo', 'https://user@example.com/org/repo'],
    [true, REPO, 'https://user@example.com/org/repo'],
    [true, 'https://user@example.com/org/repo', 'ssh://example.com/org/repo'],
    [false, '', ''],
  ];
  for (const [expected, page, url] of cases)
    assert.equal(repositoryUrlTest(page)(url), expected, `${page} and ${url}`);
  assert.throws(() => repositoryUrlTest('%%'), { message: "failed to parse URL '%%'" });
});

test('API URLs', () => {
  const cases: [expected: boolean, api: string, url: string][] = [
    [false, 'https://an.example.com/', 'https://an-example.com/'],
    [true, 'https://example.com/', 'https://example.com/'],
    [false, 'https://example.com/', 'ssh://example.com/'],
    [true, 'https://user@example.com/', 'http://example.com/'],
    [true, 'https://user@example.com/', 'https://example.com/'],
    [true, 'http://example.com/', 'https://user@example.com/'],
    [true, 'https://example.com/', 'https://user@example.com/'],
  ];
  for (const [expected, api, url] of cases) assert.equal(apiUrlTest(api)(url), expected, `${api} and ${url}`);
  assert.throws(() => apiUrlTest('%%'), { message: "failed to parse URL '%%'" });
});

test('revisions', () => {
  const branches: [target: string, revision: string, touchedHead: boolean, expected: boolean][] = [
    ['', 'main', true, true],
    ['', 'main', false, false],
    ['dev', 'dev', true, true],
    ['refs/heads/dev', 'dev', true, true],
    ['refs/heads/dev', 'main', true, false],
    ['dev', 'main', false, false],
    ['v3.14.1', 'v3.14.1', false, true],
    ['refs/tags/v3.14.1', 'v3.14.1', false, true],
  ];
  for (const [target, revision, touchedHead, expected] of branches)
    assert.equal(isBranchTouched(target, revision, touchedHead), expected, `${target} and ${revision}`);
  const refs = { 'refs/heads/feature/a': 'feature/a', 'a/b': 'b', main: 'main', '': '', 'refs/heads/': '' };
  for (const [ref, revision] of Object.entries(refs)) assert.equal(parseRevision(ref), revision);
  assert.equal(isRevisionWanted('1.2.3', '~1.2'), true);
  assert.equal(isRevisionWanted('1.3.0', '~1.2'), false);
  assert.equal(isRevisionWanted('main', '~1.2'), false);
  assert.equal(isRevisionWanted('1.2.3', 'main'), false);
  assert.equal(isRevisionWanted('main', 'main'), true);
  assert.equal(normalizeOciUrl('oci://GHCR.io/Example/Guestbook/'), 'ghcr.io/example/guestbook');
});

const SETS = ['a', 'b'].map((name) =>
  decode(appSet({ generators: [{ git: { repoURL: REPO, revision: 'main' } }] }, { name }), 'ApplicationSet'),
);

const PUSH = JSON.stringify({ ref: 'refs/heads/main', repository: { html_url: REPO } });

interface Running {
  handler: WebhookHandler;
  port: number;
  refreshed: string[];
  logged: string[];
  send(init?: RequestInit): Promise<{ status: number; text: string }>;
}

/** Serves webhooks for two ApplicationSets during a test. */
async function withServer(
  options: Partial<WebhookHandlerOptions> & {
    requestRefresh?: (name: string, signal: AbortSignal) => Promise<void>;
  },
  use: (running: Running) => Promise<void>,
): Promise<void> {
  const refreshed: string[] = [];
  const logged: string[] = [];
  const write = (message: string): void => void logged.push(message);
  const logger: Logger = { error: write, warn: write, info: write, debug: write, with: () => logger };
  const { requestRefresh, ...rest } = options;
  const handler = new WebhookHandler({
    controller: {
      // Only generators that run need more.
      services: { logger } as GeneratorServices,
      appSets: () => SETS,
      requestRefresh: async ({ metadata: { name = '' } }: ApplicationSet, signal) => {
        await requestRefresh?.(name, signal);
        refreshed.push(name);
      },
    },
    settings: {
      getSettings: () => ({ webhookSecrets: { github: '' } }) as never,
      getMaxWebhookPayloadSize: () => 1024 * 1024,
    },
    logger,
    ...rest,
  });
  const server = await WebhookServer.start({ handler, port: 0, host: '127.0.0.1' });
  const { port } = server;
  try {
    await use({
      handler,
      port,
      refreshed,
      logged,
      async send(init) {
        const response = await fetch(`http://127.0.0.1:${port}/api/webhook`, {
          method: 'POST',
          headers: { 'X-GitHub-Event': 'push' },
          body: PUSH,
          ...init,
        });
        return { status: response.status, text: await response.text() };
      },
    });
  } finally {
    await server.close();
    await handler.close();
  }
}

test('answers before the work is done, and works on what waits before it closes', async () => {
  let open = (): void => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  await withServer({ parallelism: 1, requestRefresh: () => gate }, async ({ handler, send, refreshed }) => {
    for (let i = 0; i < 3; i++) assert.deepEqual(await send(), { status: 200, text: '' });
    assert.deepEqual(refreshed, []);
    const closing = handler.close();
    assert.deepEqual(await send(), { status: 503, text: 'Queue is full, discarding webhook payload\n' });
    open();
    await closing;
    assert.deepEqual(refreshed, ['a', 'b', 'a', 'b', 'a', 'b']);
  });
});

test('gives up on what waits when it has to', async () => {
  const requestRefresh = (_: string, signal: AbortSignal): Promise<void> =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  await withServer({ parallelism: 1, requestRefresh }, async ({ handler, send, refreshed }) => {
    for (let i = 0; i < 3; i++) await send();
    await handler.close(AbortSignal.timeout(20));
    assert.deepEqual(refreshed, []);
  });
});

test('goes on after an error', async () => {
  const requestRefresh = async (name: string): Promise<void> => {
    if (name === 'a') throw new ArgoError('KUBERNETES_API', 'no connection');
  };
  await withServer({ requestRefresh }, async ({ handler, send, refreshed, logged }) => {
    await send();
    await handler.close();
    assert.deepEqual(refreshed, ['b']);
    assert.ok(logged.includes("Failed to refresh ApplicationSet 'a' for controller reprocessing"));
    assert.ok(logged.includes('refresh ApplicationSet argocd/b from webhook'));
  });
});

const TOO_LARGE = {
  status: 400,
  text: 'Webhook processing failed: payload must be valid JSON under 1 MB\n',
};

test('refuses events that are too large', async () => {
  await withServer({}, async ({ port, send, handler, refreshed }) => {
    const spaces = ' '.repeat(1024 * 1024 - PUSH.length);
    assert.equal((await send({ body: PUSH + spaces })).status, 200);
    await handler.close();
    assert.deepEqual(refreshed, ['a', 'b']);

    // The size is announced, or it is found out on the way.
    for (const header of ['Content-Length: 1048577', 'Transfer-Encoding: chunked']) {
      const socket = connect(port, '127.0.0.1');
      socket.setEncoding('utf8');
      let answer = '';
      socket.on('data', (text: string) => {
        answer += text;
      });
      socket.on('error', () => {});
      socket.write(`POST /api/webhook HTTP/1.1\r\nHost: x\r\nX-GitHub-Event: push\r\n${header}\r\n\r\n`);
      if (header.startsWith('Transfer')) socket.write(`100001\r\n${' '.repeat(0x100001)}\r\n`);
      await once(socket, 'close');
      assert.match(answer, /^HTTP\/1\.1 400 /);
      assert.ok(answer.includes(TOO_LARGE.text.trim()), answer);
      assert.match(answer, /\r\nConnection: close\r\n/);
    }
  });
});

test('survives senders that go away', async () => {
  await withServer({}, async ({ port, send }) => {
    const socket = connect(port, '127.0.0.1');
    socket.write(
      'POST /api/webhook HTTP/1.1\r\nHost: x\r\nX-GitHub-Event: push\r\nContent-Length: 9\r\n\r\n{',
    );
    await once(socket, 'connect');
    socket.destroy();
    assert.equal((await send()).status, 200);
  });
});

test('does not accept events without knowing the secrets', async () => {
  const settings = {
    getSettings: (): never => {
      throw new ArgoError('FAILED_PRECONDITION', 'server.secretkey is missing');
    },
    getMaxWebhookPayloadSize: () => 1024,
  };
  await withServer({ settings }, async ({ send, logged, refreshed, handler }) => {
    assert.deepEqual(await send(), { status: 500, text: 'Webhook processing failed\n' });
    await handler.close();
    assert.deepEqual(refreshed, []);
    assert.deepEqual(logged, ['Webhook processing failed: server.secretkey is missing']);
  });
});

test('only knows one path', async () => {
  await withServer({}, async ({ port }) => {
    const get = async (path: string): Promise<number> =>
      (await fetch(`http://127.0.0.1:${port}${path}`)).status;
    assert.equal(await get('/'), 404);
    assert.equal(await get('/api/webhook/'), 404);
    assert.equal(await get('/api/webhook?x=/'), 400);
  });
});
