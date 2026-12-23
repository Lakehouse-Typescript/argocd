/** Requests to providers: redirects, certificates, proxies and limits. */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { test } from 'node:test';
import {
  createSender,
  type HttpClientOptions,
  type ProviderRequest,
  sendFollowingRedirects,
} from '../../src/auth/http-client.ts';
import { generateSelfSigned } from '../../src/settings/key-pair.ts';

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly host: string | undefined;
  readonly authorization: string | undefined;
  readonly body: string;
}

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

async function using<T>(servers: Server[], work: () => Promise<T>): Promise<T> {
  for (const server of servers)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    return await work();
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

/** Remembers requests before it answers them. */
const remembering =
  (seen: Seen[], answer: RequestListener): RequestListener =>
  async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { method, url, headers } = request;
    seen.push({ method, url, host: headers.host, authorization: headers.authorization, body });
    answer(request, response);
  };

const send = (request: ProviderRequest, options: HttpClientOptions = {}) =>
  sendFollowingRedirects(createSender(options), request);

test('redirects keep what they may', async () => {
  const seen: Seen[] = [];
  const server = createServer(
    remembering(seen, ({ url = '' }, response) => {
      const status = Number(url.slice(1, 4));
      const port = portOf(server);
      const target = url.includes('other') ? `http://localhost:${port}/200` : '/200';
      if (status === 200) response.end('done');
      else response.writeHead(status, { Location: target }).end();
    }),
  );
  await using([server], async () => {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const headers = { Authorization: 'Bearer x', 'Content-Type': 'text/plain' };
    const post = (path: string) => send({ method: 'POST', url: base + path, headers, body: 'data' });
    for (const status of [301, 302, 303, 307, 308]) {
      seen.length = 0;
      assert.equal((await post(`/${status}`)).body, 'done');
      const keepsBody = status >= 307;
      const second = { method: keepsBody ? 'POST' : 'GET', body: keepsBody ? 'data' : '' };
      const { method, body, authorization } = seen[1] ?? {};
      assert.deepEqual({ method, body }, second);
      assert.equal(authorization, 'Bearer x');
      await post(`/${status}/other`);
      assert.equal(seen[3]?.host, `localhost:${portOf(server)}`);
      assert.equal(seen[3]?.authorization, undefined);
    }
    assert.equal((await send({ method: 'GET', url: `${base}/404` })).statusText, '404 Not Found');
  });
});

test('certificates are checked against those of the settings', async () => {
  const pair = await generateSelfSigned({ hosts: ['127.0.0.1'], organization: 'Example' });
  const server = createTlsServer(
    { cert: pair.certificate, key: pair.privateKey },
    (_, response) => void response.end('secure'),
  );
  await using([server], async () => {
    const url = `https://127.0.0.1:${portOf(server)}/`;
    const request = { method: 'GET', url } as const;
    await assert.rejects(send(request), {
      code: 'UNAVAILABLE',
      message: /^Get "https:.*self-signed certificate/,
    });
    const trusting = { tls: { ca: pair.certificate, rejectUnauthorized: true } };
    assert.equal((await send(request, trusting)).body, 'secure');
    const careless = { tls: { rejectUnauthorized: false } };
    assert.equal((await send(request, careless)).body, 'secure');
  });
});

/** Runs with other variables, as proxies come from the environment of the process. */
async function withVariables<T>(variables: Record<string, string>, work: () => Promise<T>): Promise<T> {
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
  const before = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, variables);
  try {
    return await work();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('proxies get plain requests, and tunnels for encrypted ones', async () => {
  const pair = await generateSelfSigned({ hosts: ['idp.example.com'], organization: 'Example' });
  const seen: Seen[] = [];
  const target = createTlsServer(
    { cert: pair.certificate, key: pair.privateKey },
    remembering(seen, (_, response) => void response.end('from the provider')),
  );
  const tunnels: string[] = [];
  const proxy = createServer(remembering(seen, (_, response) => void response.end('from the proxy')));
  proxy.on('connect', ({ url, headers }: IncomingMessage, client: Socket) => {
    tunnels.push(`${url} ${headers['proxy-authorization']}`);
    const upstream = connect(portOf(target), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.pipe(client).pipe(upstream);
    });
    const stop = (): void => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on('error', stop).on('close', stop);
    client.on('error', stop).on('close', stop);
  });
  await using([target, proxy], async () => {
    const address = `http://user:pass@127.0.0.1:${portOf(proxy)}`;
    await withVariables({ HTTP_PROXY: address, HTTPS_PROXY: address }, async () => {
      const plain = await send({ method: 'GET', url: 'http://idp.example.com/keys?a=b' });
      assert.equal(plain.body, 'from the proxy');
      assert.equal(seen[0]?.url, 'http://idp.example.com/keys?a=b');
      assert.equal(seen[0]?.host, 'idp.example.com');
      const tls = { ca: pair.certificate, rejectUnauthorized: true };
      const secure = await send({ method: 'POST', url: 'https://idp.example.com/token', body: 'x' }, { tls });
      assert.equal(secure.body, 'from the provider');
      assert.deepEqual(tunnels, ['idp.example.com:443 Basic dXNlcjpwYXNz']);
      assert.equal(seen[1]?.body, 'x');
    });
  });
});

test('requests to Dex go to its own address', async () => {
  const seen: Seen[] = [];
  const server = createServer(remembering(seen, (_, response) => void response.end('dex')));
  await using([server], async () => {
    const dex = { server: new URL(`http://127.0.0.1:${portOf(server)}`) };
    const url = 'https://argocd.example.com:8443/api/dex/keys?x=1';
    assert.equal((await send({ method: 'GET', url }, dex)).body, 'dex');
    assert.equal(seen[0]?.url, '/api/dex/keys?x=1');
    assert.equal(seen[0]?.host, `127.0.0.1:${portOf(server)}`);
  });
});

test('broken answers and aborted requests are errors', async () => {
  const server = createServer(({ url }, response) => {
    if (url === '/close') response.destroy();
    if (url === '/cut')
      response.writeHead(200, { 'Content-Length': '100' }).write('part', () => response.destroy());
    if (url === '/huge') {
      const chunk = Buffer.alloc(1024 * 1024);
      const more = (): void => {
        while (!response.destroyed && response.write(chunk));
      };
      response.on('drain', more);
      more();
    }
  });
  await using([server], async () => {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const get = (path: string, signal?: AbortSignal) =>
      send({ method: 'GET', url: base + path, ...(signal && { signal }) });
    await assert.rejects(get('/close'), { code: 'UNAVAILABLE', message: /^Get "http:.*\/close": / });
    await assert.rejects(get('/cut'), { code: 'UNAVAILABLE' });
    await assert.rejects(get('/huge'), { message: /the answer is too long$/ });
    await assert.rejects(get('/hang', AbortSignal.timeout(20)), {
      code: 'ABORTED',
      message: /context canceled$/,
    });
    await assert.rejects(get('/hang', AbortSignal.abort()), { code: 'ABORTED' });
    await assert.rejects(send({ method: 'GET', url: 'ftp://user:secret@idp.example.com/' }), {
      message: 'Get "ftp://user:***@idp.example.com/": unsupported protocol scheme "ftp"',
    });
  });
});
