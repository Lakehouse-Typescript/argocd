/**
 * A server for charts and images, for tests that must not use the internet. It runs in its own process, so that the
 * original can be asked while a test waits. Usage: `node package-server.ts <directory>`; prints its address.
 *
 * - `charts/`: static files, with a password below `charts/private/`
 * - `registry/<repository>/manifests/<tag or digest>` and `registry/<repository>/blobs/<digest>`: an OCI registry.
 *   Repositories below `basic/` need a password, those below `token/` a token.
 *
 * Every request is a line in the file `requests.log`.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const root = process.argv[2] ?? '.';
const PASSWORD = `Basic ${Buffer.from('jane:secret').toString('base64')}`;
const TOKEN = 'Bearer registry-token';

const server = createServer((request, response) => {
  const { method = 'GET', url: target = '/' } = request;
  appendFileSync(join(root, 'requests.log'), `${method} ${target}\n`);
  const url = new URL(target, 'http://localhost');
  const path = decodeURIComponent(url.pathname);
  if (path.split('/').includes('..')) reply(response, 400, 'bad path');
  else if (path === '/token') giveToken(request, response, url);
  else if (path.startsWith('/charts/')) serveChart(request, response, path);
  else if (path === '/v2/') reply(response, 200, '{}');
  else if (path.startsWith('/v2/')) serveRegistry(request, response, path.slice('/v2/'.length), url);
  else reply(response, 404, 'not found');
});

function reply(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-length': Buffer.byteLength(body), ...headers }).end(body);
}

function fail(
  response: ServerResponse,
  status: number,
  code: string,
  headers?: Record<string, string>,
): void {
  const body = JSON.stringify({ errors: [{ code, message: code.toLowerCase().replaceAll('_', ' ') }] });
  reply(response, status, body, { 'content-type': 'application/json', ...headers });
}

function giveToken(request: IncomingMessage, response: ServerResponse, url: URL): void {
  if (request.headers.authorization !== PASSWORD || !url.searchParams.get('scope')) {
    fail(response, 401, 'UNAUTHORIZED');
  } else reply(response, 200, JSON.stringify({ token: TOKEN.slice('Bearer '.length) }));
}

function serveChart(request: IncomingMessage, response: ServerResponse, path: string): void {
  const file = join(root, path);
  if (path.startsWith('/charts/private/') && request.headers.authorization !== PASSWORD) {
    reply(response, 401, 'no access');
  } else if (!existsSync(file) || !statSync(file).isFile()) reply(response, 404, 'not found');
  else reply(response, 200, readFileSync(file));
}

function serveRegistry(request: IncomingMessage, response: ServerResponse, path: string, url: URL): void {
  const host = request.headers.host ?? '';
  const { authorization } = request.headers;
  if (path.startsWith('basic/') && authorization !== PASSWORD) {
    fail(response, 401, 'UNAUTHORIZED', { 'www-authenticate': 'Basic realm="registry"' });
    return;
  }
  const [, name = '', kind = '', reference = ''] = /^(.+)\/(manifests|blobs|tags)\/([^/]+)$/.exec(path) ?? [];
  if (path.startsWith('token/') && authorization !== TOKEN) {
    const challenge = `Bearer realm="http://${host}/token",service="registry",scope="repository:${name}:pull"`;
    fail(response, 401, 'UNAUTHORIZED', { 'www-authenticate': challenge });
    return;
  }
  const directory = join(root, 'registry', name);
  if (kind === 'tags') {
    listTags(response, name, join(directory, 'manifests'), url);
    return;
  }
  const file = join(directory, kind, reference);
  if (!existsSync(file)) {
    fail(response, 404, kind === 'manifests' ? 'MANIFEST_UNKNOWN' : 'BLOB_UNKNOWN');
    return;
  }
  const content = readFileSync(file);
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const type =
    kind === 'manifests' ? JSON.parse(content.toString('utf8')).mediaType : 'application/octet-stream';
  const headers = { 'content-type': type, 'docker-content-digest': digest };
  if (request.method === 'HEAD') {
    response.writeHead(200, { 'content-length': content.length, ...headers }).end();
  } else reply(response, 200, content, headers);
}

/** Lists two tags per page. */
function listTags(response: ServerResponse, name: string, directory: string, url: URL): void {
  if (!existsSync(directory)) {
    fail(response, 404, 'NAME_UNKNOWN');
    return;
  }
  const all = readdirSync(directory).filter((tag) => !tag.startsWith('sha256:'));
  const last = url.searchParams.get('last') ?? '';
  const rest = all.sort().filter((tag) => tag > last);
  const tags = rest.slice(0, 2);
  const next = `</v2/${name}/tags/list?last=${encodeURIComponent(tags.at(-1) ?? '')}&n=2>; rel="next"`;
  reply(response, 200, JSON.stringify({ name, tags }), {
    'content-type': 'application/json',
    ...(rest.length > tags.length ? { link: next } : {}),
  });
}

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`127.0.0.1:${(server.address() as AddressInfo).port}\n`);
});
