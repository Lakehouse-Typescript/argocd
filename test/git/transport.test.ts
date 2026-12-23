/** Commands, HTTP requests and proxies. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer } from 'node:net';
import { after, describe, test } from 'node:test';
import { type CommandError, redactSecrets, runCommand } from '../../src/git/exec.ts';
import { type HttpRequest, readBody, sendRequest } from '../../src/git/http.ts';
import { proxyFor, withProxyEnv } from '../../src/git/proxy.ts';
import { createCertificate, serve } from './support.ts';

const shell = (script: string, options = {}) => runCommand('/bin/sh', ['-c', script], options);

describe('runCommand', () => {
  test('returns the output without the last line break', async () => {
    assert.equal(await shell('echo a; echo; echo err >&2'), 'a\n');
    assert.equal(await shell('echo a; echo err >&2', { captureStderr: true }), 'a\nerr');
    assert.equal(await shell('cat', { input: 'text ü' }), 'text ü');
    assert.equal(await shell('echo $A$B', { env: { A: '1' } }), '1');
  });

  test('explains failures without secrets', async () => {
    const redact = redactSecrets(['s3cret']);
    await assert.rejects(
      runCommand('sh', ['-c', 'echo out; echo s3cret bad >&2; exit 3', 's3cret'], { redact }),
      {
        code: 'INTERNAL',
        message: '`sh -c echo out; echo ****** bad >&2; exit 3 ******` failed exit status 3: ****** bad',
        output: 'out',
        reason: 'exit status 3',
      },
    );
    await assert.rejects(runCommand('does-not-exist', []), {
      message: 'exec: "does-not-exist": executable file not found in $PATH',
    });
    await assert.rejects(shell('kill -9 $$'), /failed signal: killed/);
  });

  test('stops the command and its children', async () => {
    const start = Date.now();
    await assert.rejects(
      shell('sleep 20 & sleep 20', { timeoutMs: 50, graceMs: 100 }),
      (error: CommandError) => {
        assert.equal(error.code, 'TIMEOUT');
        assert.match(error.message, /failed timeout after 50ms$/);
        return true;
      },
    );
    await assert.rejects(shell("trap '' TERM; sleep 1; sleep 20", { timeoutMs: 50, graceMs: 100 }), {
      code: 'TIMEOUT',
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(shell('sleep 20', { signal: controller.signal }), { code: 'ABORTED' });
    await assert.rejects(shell('true', { signal: AbortSignal.abort() }), { code: 'ABORTED' });
    assert.ok(Date.now() - start < 4000);
  });
});

test('proxyFor', () => {
  const env = { HTTP_PROXY: 'env:1', https_proxy: 'http://env:2', NO_PROXY: 'direct.example.com' };
  const proxy = 'http://proxy:8888';
  const cases: [url: string, settings: { proxy?: string; noProxy?: string }, expected: string | undefined][] =
    [
      ['http://a.example.com', {}, 'http://env:1'],
      ['https://a.example.com', {}, 'http://env:2'],
      ['https://direct.example.com', {}, undefined],
      ['https://direct.example.com', { proxy }, proxy],
      ['https://a.example.com', { proxy, noProxy: 'example.com' }, undefined],
      ['https://example.com', { proxy, noProxy: '.example.com' }, proxy],
      ['https://a.example.com', { proxy, noProxy: '*.example.com' }, undefined],
      ['https://an-example.com', { proxy, noProxy: 'example.com' }, proxy],
      ['https://a.example.com', { proxy, noProxy: 'b, a.example.com:443' }, undefined],
      ['https://a.example.com', { proxy, noProxy: 'a.example.com:80' }, proxy],
      ['https://a.example.com', { proxy, noProxy: '*' }, undefined],
      ['https://10.1.2.3', { proxy, noProxy: '10.0.0.0/8' }, undefined],
      ['https://11.1.2.3', { proxy, noProxy: '10.0.0.0/8' }, proxy],
      ['https://127.0.0.1', { proxy }, undefined],
      ['https://localhost', { proxy }, undefined],
      ['https://[::1]:8443', { proxy }, undefined],
      ['https://a.example.com', { proxy: 'proxy:1' }, 'http://proxy:1'],
    ];
  for (const [url, settings, expected] of cases) {
    assert.equal(proxyFor(new URL(url), settings, env), expected, `${url} ${JSON.stringify(settings)}`);
  }
});

test('withProxyEnv replaces the variables', () => {
  const env = { key: 'val', http_proxy: 'a', HTTPS_PROXY: 'b', No_Proxy: 'c' };
  assert.equal(withProxyEnv(env, {}), env);
  assert.deepEqual(withProxyEnv(env, { proxy: 'https://proxy:5000', noProxy: '.example.com' }), {
    key: 'val',
    http_proxy: 'https://proxy:5000',
    https_proxy: 'https://proxy:5000',
    no_proxy: '.example.com',
  });
});

describe('sendRequest', async () => {
  const certificate = createCertificate('repo.example.com');
  const client = createCertificate('client.example.com');
  const tls = { ...certificate, ca: client.cert, requestCert: true, rejectUnauthorized: false };
  const secure = await serve(
    (request, response) => {
      const socket = request.socket as import('node:tls').TLSSocket;
      response.end(`${request.headers.host} ${socket.authorized} ${request.headers.authorization}`);
    },
    { tls },
  );
  const plain = await serve((request, response) => {
    const url = new URL(request.url ?? '', 'http://localhost');
    if (url.pathname === '/redirect')
      response.writeHead(302, { location: url.searchParams.get('to') ?? '' }).end();
    else if (url.pathname === '/slow') return;
    else if (url.pathname === '/stuck') response.write('start');
    else response.end(`${request.method} ${url.pathname} ${request.headers.authorization ?? 'anonymous'}`);
  });
  const read = async (request: HttpRequest): Promise<string> =>
    (await readBody(await sendRequest(request), 1000)).toString();

  test('checks certificates', async () => {
    const url = secure;
    await assert.rejects(read({ url }), { code: 'UNAVAILABLE' });
    assert.match(await read({ url, tls: { insecure: true } }), / false /);
    assert.match(await read({ url, tls: { insecure: true, ...client } }), / true /);
    // The certificate is trusted, but it is for another host.
    await assert.rejects(read({ url, tls: { insecure: false, ca: certificate.cert } }), {
      code: 'UNAVAILABLE',
    });
  });

  test('keeps credentials on their host when it follows redirects', async () => {
    const headers = { authorization: 'Basic secret' };
    const other = await serve((request, response) => {
      response.end(`other ${request.headers.authorization ?? 'anonymous'}`);
    });
    const redirect = (to: string): string => `${plain}/redirect?to=${encodeURIComponent(to)}`;
    assert.equal(await read({ url: redirect('/a'), headers }), 'GET /a Basic secret');
    // The same address with another name is another host.
    const renamed = other.replace('127.0.0.1', 'localhost');
    assert.equal(await read({ url: redirect(renamed), headers }), 'other anonymous');
    const response = await sendRequest({ url: redirect('/a'), maxRedirects: 0 });
    assert.equal(response.status, 302);
    response.body.destroy();
    let loop = '/a';
    for (let index = 0; index < 11; index++) loop = `/redirect?to=${encodeURIComponent(loop)}`;
    await assert.rejects(read({ url: plain + loop }), /stopped after 10 redirects/);
    await assert.rejects(read({ url: redirect('/a'), isRedirectAllowed: () => false }), {
      name: 'ArgoError',
    });
  });

  test('has limits', async () => {
    await assert.rejects(readBody(await sendRequest({ url: plain }), 5), { name: 'ArgoError' });
    await assert.rejects(read({ url: `${plain}/slow`, timeoutMs: 50 }), { code: 'TIMEOUT' });
    await assert.rejects(read({ url: `${plain}/stuck`, timeoutMs: 50 }), { code: 'TIMEOUT' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(read({ url: `${plain}/slow`, signal: controller.signal }), { code: 'ABORTED' });
    await assert.rejects(read({ url: 'http://127.0.0.1:1/' }), /connection refused/);
    await assert.rejects(read({ url: 'file:///etc/passwd' }), { name: 'ArgoError' });
  });

  test('uses HTTP proxies', async () => {
    const seen: string[] = [];
    const proxy = createServer((request, response) => {
      seen.push(`${request.url} ${request.headers['proxy-authorization']}`);
      response.end('from the proxy');
    });
    proxy.on('connect', (request, socket) => {
      seen.push(`${request.url} ${request.headers['proxy-authorization']}`);
      if (request.url === 'closed.example.com:443') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const target = connect(Number(new URL(secure).port), '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 OK\r\n\r\n');
        target.pipe(socket).pipe(target);
      });
      target.on('error', () => socket.destroy());
      socket.on('error', () => target.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    after(() => {
      proxy.closeAllConnections();
      proxy.close();
    });
    const address = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const settings = { proxy: `http://user:pa%40ss@${address}` };
    const authorization = `Basic ${Buffer.from('user:pa@ss').toString('base64')}`;
    assert.equal(await read({ url: 'http://repo.example.com/a', proxy: settings }), 'from the proxy');
    const tls = { insecure: false, ca: certificate.cert };
    assert.match(
      await read({ url: 'https://repo.example.com/a', proxy: settings, tls }),
      /^repo\.example\.com false/,
    );
    await assert.rejects(
      read({ url: 'https://closed.example.com/', proxy: settings, tls }),
      (error: Error) => {
        assert.match(error.message, /Forbidden/);
        assert.doesNotMatch(error.message, /pa%40ss|pa@ss/);
        return true;
      },
    );
    assert.deepEqual(seen, [
      `http://repo.example.com/a ${authorization}`,
      `repo.example.com:443 ${authorization}`,
      `closed.example.com:443 ${authorization}`,
    ]);
  });

  test('uses SOCKS5 proxies', async () => {
    const seen: string[] = [];
    const proxy = createTcpServer((socket) => {
      let step = 0;
      socket.on('data', (data) => {
        if (step === 0) socket.write(Buffer.from([5, 2]));
        else if (step === 1) {
          const nameLength = data[1] ?? 0;
          seen.push(`${data.subarray(2, 2 + nameLength)} ${data.subarray(3 + nameLength)}`);
          socket.write(Buffer.from([1, 0]));
        } else if (step === 2) {
          const length = data[4] ?? 0;
          seen.push(`${data.subarray(5, 5 + length)}:${data.readUInt16BE(5 + length)}`);
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.removeAllListeners('data');
          const target = connect(Number(new URL(secure).port), '127.0.0.1');
          target.pipe(socket).pipe(target);
          target.on('error', () => socket.destroy());
        }
        step++;
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    after(() => proxy.close());
    const url = `socks5://user:pass@127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const answer = await read({
      url: 'https://repo.example.com/',
      proxy: { proxy: url },
      tls: { insecure: false, ca: certificate.cert },
    });
    assert.match(answer, /^repo\.example\.com/);
    assert.deepEqual(seen, ['user pass', 'repo.example.com:443']);
  });
});
