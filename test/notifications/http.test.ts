/** The HTTP client of the services: proxies, certificates, limits and secrets. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { errorMessage } from '../../src/errors.ts';
import { HttpClient, HttpError, type HttpSettings } from '../../src/notifications/http.ts';
import { type LogLine, recordingLogger } from './support.ts';

const logs: LogLine[] = [];
const servers: Server[] = [];

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}
const serve = (listener: RequestListener): Promise<number> => listen(createServer(listener));

const clientOf = (serviceUrl: string, settings: Partial<HttpSettings> = {}, insecure = false): HttpClient =>
  new HttpClient({ logger: recordingLogger(logs), env: {}, ...settings }, { serviceUrl, insecure });
const signal = AbortSignal.timeout(20_000);
const get = (url: string, settings: Partial<HttpSettings> = {}, insecure = false) =>
  clientOf(url, settings, insecure).send({ method: 'GET', url }, signal);

/** A proxy that opens every tunnel to one port. */
async function proxyTo(port: number, seen: string[]): Promise<number> {
  const proxy = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers['proxy-authorization'] ?? ''}`);
    response.end('from the proxy');
  });
  proxy.on('connect', (request, socket: Socket) => {
    seen.push(`CONNECT ${request.url} ${request.headers['proxy-authorization'] ?? ''}`);
    const target = connect(port, '127.0.0.1');
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    target.pipe(socket).pipe(target);
    for (const end of [socket, target]) end.on('error', () => end.destroy());
  });
  return listen(proxy);
}

describe('the HTTP client', () => {
  const directory = mkdtempSync(join(tmpdir(), 'http-'));
  let cert = '';
  let securePort = 0;

  before(async () => {
    const files = ['cert.pem', 'key.pem'].map((name) => join(directory, name));
    const [certFile = '', keyFile = ''] = files;
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
        '-keyout',
        keyFile,
        '-out',
        certFile,
        '-subj',
        '/CN=x',
        '-addext',
        'subjectAltName=DNS:secure.example.com,IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    cert = readFileSync(certFile, 'utf8');
    const server = createSecureServer({ cert, key: readFileSync(keyFile) }, (request, response) => {
      response.end(`secure ${request.url}`);
    });
    securePort = await listen(server);
  });
  after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(directory, { recursive: true });
  });

  it('sends requests to http addresses through the proxy', async () => {
    const seen: string[] = [];
    const port = await proxyTo(0, seen);
    const env = { HTTP_PROXY: `http://user:p%40ss@127.0.0.1:${port}`, NO_PROXY: 'direct.example.com' };
    const response = await get('http://a.example.com/x?y=z', { env });
    assert.equal(response.body, 'from the proxy');
    const authorization = `Basic ${Buffer.from('user:p@ss').toString('base64')}`;
    assert.deepEqual(seen, [`GET http://a.example.com/x?y=z ${authorization}`]);
  });

  it('reaches https addresses through a tunnel', async () => {
    const seen: string[] = [];
    const env = { https_proxy: `127.0.0.1:${await proxyTo(securePort, seen)}` };
    const certificatesFor = async (): Promise<string> => cert;
    const { body } = await get('https://secure.example.com/x', { env, certificatesFor });
    assert.equal(body, 'secure /x');
    assert.deepEqual(seen, ['CONNECT secure.example.com:443 ']);
  });

  it('checks certificates', async () => {
    const url = `https://127.0.0.1:${securePort}/x`;
    const hosts: string[] = [];
    const certificatesFor = async (host: string): Promise<string> => {
      hosts.push(host);
      return cert;
    };
    assert.equal((await get(url, { certificatesFor })).body, 'secure /x');
    assert.deepEqual(hosts, [`127.0.0.1:${securePort}`]);
    assert.equal((await get(url, {}, true)).body, 'secure /x');
    await assert.rejects(get(url), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.isTemporary, false);
      assert.match(error.message, /^Get "https:\/\/127\.0\.0\.1:\d+": self-signed certificate/);
      return true;
    });
  });

  it('gives up when the server does not answer', async () => {
    const port = await serve(() => undefined);
    await assert.rejects(get(`http://127.0.0.1:${port}/`, { timeoutMs: 100 }), /context deadline exceeded$/);
  });

  it('stops when the caller does', async () => {
    const port = await serve(() => undefined);
    const url = `http://127.0.0.1:${port}/`;
    const sent = clientOf(url).send({ method: 'GET', url }, AbortSignal.timeout(50));
    await assert.rejects(sent, { code: 'ABORTED' });
  });

  it('unpacks answers and limits their size', async () => {
    const port = await serve((request, response) => {
      const size = Number(request.url?.slice(1));
      response.setHeader('Content-Encoding', 'gzip');
      response.end(gzipSync(Buffer.alloc(size, 'x')));
    });
    assert.equal((await get(`http://127.0.0.1:${port}/1000`)).body, 'x'.repeat(1000));
    await assert.rejects(get(`http://127.0.0.1:${port}/${20 * 1024 * 1024}`), HttpError);
  });

  it('shows no secrets of URLs', async () => {
    const urls = [
      'http://user:secret@127.0.0.1:1/secret?key=secret',
      'http://127.0.0.1:1/\nsecret',
      'secret:secret',
    ];
    for (const url of urls) {
      const error = await get(url).then(() => undefined, errorMessage);
      assert.ok(error && !error.includes('/secret') && !error.includes('key='), error);
      assert.ok(!error.includes('user:'), error);
    }
    assert.ok(!JSON.stringify(logs).includes('secret'));
  });

  it('keeps credentials away from other hosts after a redirect', async () => {
    const seen: (string | undefined)[] = [];
    const other = await serve((request, response) => {
      seen.push(request.headers.authorization);
      response.end('other');
    });
    const port = await serve((request, response) => {
      const host = request.url === '/same' ? `127.0.0.1:${other}` : `localhost:${other}`;
      response.writeHead(307, { Location: `http://${host}/` }).end();
    });
    for (const path of ['same', 'other']) {
      const url = `http://127.0.0.1:${port}/${path}`;
      const headers = [['Authorization', 'Bearer x']] as const;
      await clientOf(url).send({ method: 'POST', url, headers, body: 'b' }, signal);
    }
    assert.deepEqual(seen, ['Bearer x', undefined]);
  });
});
