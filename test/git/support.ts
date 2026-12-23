/** Small Git repositories and a local Git server for the tests. */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';

/** Creates a directory that is deleted after the tests. */
export function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'argocd-test-')));
  after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Jane Doe',
  GIT_AUTHOR_EMAIL: 'jane@example.com',
  GIT_AUTHOR_DATE: '2024-01-02T03:04:05Z',
  GIT_COMMITTER_NAME: 'Jane Doe',
  GIT_COMMITTER_EMAIL: 'jane@example.com',
  GIT_COMMITTER_DATE: '2024-01-02T03:04:05Z',
};

/** Keeps the settings of the machine out of the tests. */
const NO_SETTINGS = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

/** Runs a command and returns its output without the last line break. */
export function command(
  directory: string,
  name: string,
  args: readonly string[],
  options: { env?: Record<string, string>; input?: string } = {},
): string {
  const { status, stdout, stderr, error } = spawnSync(name, args, {
    cwd: directory,
    env: { ...process.env, ...NO_SETTINGS, ...options.env },
    input: options.input ?? '',
    encoding: 'utf8',
  });
  if (error) throw error;
  if (status !== 0) throw new Error(`${name} ${args.join(' ')}: ${stderr}`);
  return stdout.replace(/\n$/, '');
}

/** A repository with a work tree. Its commits have the same ids in every run. */
export class TestRepository {
  readonly directory: string;

  constructor(directory = temporaryDirectory()) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true });
    this.git('init', '--quiet', '--initial-branch=master');
  }

  get url(): string {
    return `file://${this.directory}`;
  }

  git(...args: string[]): string {
    return command(this.directory, 'git', args, { env: IDENTITY });
  }

  /** Writes files, commits everything, and returns the commit id. */
  commit(files: Record<string, string> = {}, message = 'change'): string {
    this.write(files);
    this.git('add', '--all');
    this.git('commit', '--quiet', '--allow-empty', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }

  write(files: Record<string, string>): void {
    for (const [name, content] of Object.entries(files)) {
      const file = join(this.directory, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
}

/** Options of {@link serve}. */
export interface ServeOptions {
  tls?: { cert: string; key: string; ca?: string; requestCert?: boolean; rejectUnauthorized?: boolean };
}

/** Starts an HTTP(S) server on this machine and returns its URL; it is stopped after the tests. */
export async function serve(handler: RequestListener, options: ServeOptions = {}): Promise<string> {
  const server = options.tls ? createTlsServer(options.tls, handler) : createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}`;
}

/** Serves the repositories below a directory over HTTP, with the program that Git has for this. */
export function gitHandler(root: string, isAllowed: (request: IncomingMessage) => boolean = () => true) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    if (!isAllowed(request)) {
      response.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end('no access');
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const backend = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        ...NO_SETTINGS,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? 'GET',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
        REMOTE_USER: 'test',
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    backend.on('close', () => {
      const output = Buffer.concat(chunks);
      const end = output.indexOf('\r\n\r\n');
      let status = 200;
      for (const line of output.toString('latin1', 0, end).split('\r\n')) {
        const [name = '', value = ''] = line.split(': ');
        if (name === 'Status') status = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.writeHead(status).end(output.subarray(end + 4));
    });
  };
}

/** Creates a self-signed certificate for a host. */
export function createCertificate(host: string): { cert: string; key: string } {
  const directory = temporaryDirectory();
  command(directory, 'openssl', [
    ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'],
    ...['-keyout', 'key.pem', '-out', 'cert.pem', '-subj', `/CN=${host}`],
    ...['-addext', `subjectAltName=DNS:${host}`],
  ]);
  const read = (name: string): string => readFileSync(join(directory, name), 'utf8');
  return { cert: read('cert.pem'), key: read('key.pem') };
}
