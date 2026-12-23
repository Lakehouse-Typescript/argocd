/**
 * Serves the built user interface like an API server does, and passes everything else on to one.
 *
 * The original only serves the page that is built into it, so its own page can not be replaced by an option.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { basename, extname, join } from 'node:path';

/** A running site. */
export interface Site {
  /** Address of the start page, with a slash at the end. */
  readonly url: string;
  /** Passes nothing on while it is false, as if the server had gone away. */
  isOnline: boolean;
  close(): Promise<void>;
}

const TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Starts a site on a free port.
 *
 * @param directory what `scripts/build-ui.ts` has built
 * @param backend address of the API server
 * @param base path below which the site lives, such as `/tools/argocd/`
 */
export async function startSite(directory: string, backend: string, base = '/', port = 0): Promise<Site> {
  const target = new URL(backend);
  const readPage = (): string =>
    readFileSync(join(directory, 'index.html'), 'utf8').replace(
      /<base href="(.*?)">/,
      `<base href="${base}">`,
    );
  const sockets = new Set<Socket>();
  const site = { url: '', isOnline: true, close };

  const forward = (incoming: IncomingMessage) => {
    const path = `/${(incoming.url ?? '').slice(base.length)}`;
    return request({
      host: target.hostname,
      port: target.port,
      method: incoming.method,
      path,
      headers: incoming.headers,
    });
  };
  const readAsset = (path: string): Buffer | undefined => {
    if (path !== basename(path) || !Object.hasOwn(TYPES, extname(path))) return undefined;
    try {
      return readFileSync(join(directory, path));
    } catch {
      return undefined;
    }
  };
  const server = createServer((incoming, response: ServerResponse) => {
    const { pathname } = new URL(incoming.url ?? '/', 'http://site');
    if (!pathname.startsWith(base)) return void response.writeHead(302, { Location: base }).end();
    const asset = readAsset(pathname.slice(base.length));
    if (asset) {
      const type = TYPES[extname(pathname)];
      return void response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=60' }).end(asset);
    }
    const isPage = incoming.method === 'GET' && (incoming.headers.accept ?? '').includes('text/html');
    if (isPage && !/^(?:api|auth)\//.test(pathname.slice(base.length))) {
      const security = "frame-ancestors 'self'; script-src 'self'; object-src 'none'";
      return void response
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': security })
        .end(readPage());
    }
    if (!site.isOnline) return void incoming.socket.destroy();
    const outgoing = forward(incoming);
    outgoing.on('response', (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
      answer.on('error', () => response.destroy());
    });
    outgoing.on('error', () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
    response.on('close', () => outgoing.destroy());
    incoming.pipe(outgoing);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (incoming, socket, head) => {
    const outgoing = forward(incoming);
    outgoing.on('upgrade', (answer, other) => {
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2)
        lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      other.write(head);
      other.pipe(socket).pipe(other);
      const end = (): void => {
        other.destroy();
        socket.destroy();
      };
      for (const side of [other, socket]) side.on('error', end).on('close', end);
    });
    outgoing.on('response', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    outgoing.on('error', () => socket.destroy());
    outgoing.end();
  });
  async function close(): Promise<void> {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  }
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  site.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${base}`;
  return site;
}

if (import.meta.main) {
  const [directory = '', backend = '', base = '/', port = '0'] = process.argv.slice(2);
  const site = await startSite(directory, backend, base, Number(port));
  process.stdout.write(`${site.url}\n`);
}
