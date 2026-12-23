/**
 * A small API server for tests of the user interface. It answers with what the original has answered (see
 * `record.ts`), keeps changes in memory, and lets tests send events, break connections and refuse requests.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Application, ApplicationSet, AppProject } from '../../../src/api/types.ts';
import type { LogEntry } from '../../../src/rpc/messages.ts';
import { keyOf } from '../../../src/ui/lib/application.ts';
import type { Recording } from './record.ts';

const RECORDING = JSON.parse(
  readFileSync(new URL('../fixtures/recorded.json', import.meta.url), 'utf8'),
) as Recording;
export const PASSWORD = 'correct horse battery';
const NAMESPACE = 'ui-argocd';

/** One request that the server got. */
export interface SeenRequest {
  readonly verb: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  /** Whether the browser went away before the answer had ended. */
  wasAborted: boolean;
  isOpen: boolean;
}

/** A status and an object. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** Answers a request in place of the server. Undefined leaves it to the server. */
type Handler = (request: SeenRequest) => Answer | undefined | Promise<Answer | undefined>;

/** How errors look in the original. */
export const failure = (status: number, code: number, message: string): Answer => ({
  status,
  body: { error: message, code, message },
});

type Named = { metadata: { name?: string; namespace?: string; resourceVersion?: string } };

export class FakeApi {
  readonly requests: SeenRequest[] = [];
  readonly applications = new Map<string, Application>();
  readonly #answers = new Map<string, unknown>();
  readonly #streams = new Set<{ path: string; name: string | null; response: ServerResponse }>();
  readonly #handlers: { verb: string; path: RegExp; handler: Handler }[] = [];
  readonly #sockets = new Set<Socket>();
  readonly #server = createServer((request, response) => {
    this.#answer(request, response).catch(() => response.destroy());
  });
  /** Everybody has to log in again after this changes. */
  session = 'session-1';
  #version = 1000;

  constructor() {
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    this.reset();
  }

  /** Forgets all changes. */
  reset(): void {
    this.requests.length = 0;
    this.#handlers.length = 0;
    this.#answers.clear();
    this.applications.clear();
    this.session = 'session-1';
    for (const [key, value] of Object.entries(structuredClone(RECORDING))) this.#answers.set(key, value);
    for (const key of Object.keys(RECORDING)) {
      const [path = ''] = key.split('?');
      if (/^\/v1\/applications\/[^/]+$/.test(path)) this.put(this.#answers.get(key) as Application);
    }
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
  }

  async close(): Promise<void> {
    const closed = new Promise((resolve) => this.#server.close(resolve));
    for (const socket of this.#sockets) socket.destroy();
    await closed;
  }

  /** Answers some requests in another way. The latest handler for a path wins. */
  handle(verb: string, path: RegExp, handler: Handler): void {
    this.#handlers.unshift({ verb, path, handler });
  }

  /** Never answers some requests, so that tests can see who gives up. */
  stall(verb: string, path: RegExp): void {
    this.handle(verb, path, () => new Promise(() => undefined));
  }

  /** A recorded answer. */
  recorded<T>(path: string): T {
    return this.#answers.get(path) as T;
  }

  /** Paths and queries of recorded answers. */
  recordedPaths(pattern: RegExp): string[] {
    return [...this.#answers.keys()].filter((key) => pattern.test(key));
  }

  /** Changes a recorded answer. */
  change<T>(path: string, change: (answer: T) => T): void {
    this.#answers.set(path, change(this.#answers.get(path) as T));
  }

  /** Requests to a path, in order. */
  seen(verb: string, path: RegExp): SeenRequest[] {
    return this.requests.filter((request) => request.verb === verb && path.test(request.path));
  }

  /** Adds or replaces an application without telling anybody. */
  put(application: Application): Application {
    const metadata = { ...application.metadata, resourceVersion: String(++this.#version) };
    const next = { ...application, metadata: { namespace: NAMESPACE, ...metadata } };
    this.applications.set(keyOf(next), next);
    return next;
  }

  /** Adds, replaces or removes an application and tells everybody who watches. */
  update(application: Application, type: 'ADDED' | 'MODIFIED' | 'DELETED' = 'MODIFIED'): Application {
    const next = this.put(application);
    if (type === 'DELETED') this.applications.delete(keyOf(next));
    this.send('/v1/stream/applications', { type, application: next }, next.metadata.name);
    return next;
  }

  application(name: string): Application {
    const found = this.applications.get(`${NAMESPACE}/${name}`);
    if (!found) throw new Error(`there is no application ${name}`);
    return found;
  }

  /** Sends a message to the open streams of a path. */
  send(path: string, result: unknown, name?: string): void {
    for (const stream of this.#streams)
      if (stream.path === path && (stream.name === null || stream.name === name))
        stream.response.write(`data: ${JSON.stringify({ result })}\n\n`);
  }

  /** The body of the last request to a path. */
  lastBody<T>(verb: string, path: RegExp): T {
    const body = this.seen(verb, path).at(-1)?.body;
    if (body === undefined) throw new Error(`there was no ${verb} with a body to ${path}`);
    return body as T;
  }

  /** How many streams of a path are open. */
  openStreams(path: RegExp): number {
    return [...this.#streams].filter((stream) => path.test(stream.path)).length;
  }

  /** Breaks all open streams, as a restart of the server does. */
  breakStreams(): void {
    for (const { response } of this.#streams) response.destroy();
  }

  async #answer(message: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname, searchParams } = new URL(message.url ?? '/', 'http://server');
    const text = Buffer.concat(await message.toArray()).toString();
    const request: SeenRequest = {
      verb: message.method ?? 'GET',
      path: pathname.replace(/^\/api/, ''),
      query: searchParams,
      body: text === '' ? undefined : JSON.parse(text),
      wasAborted: false,
      isOpen: true,
    };
    this.requests.push(request);
    response.on('close', () => {
      request.isOpen = false;
      request.wasAborted = !response.writableFinished;
    });
    const reply = (status: number, body: unknown, headers = {}): void => {
      response
        .writeHead(status, { 'Content-Type': 'application/json', ...headers })
        .end(JSON.stringify(body));
    };
    for (const { verb, path, handler } of this.#handlers) {
      if (verb !== request.verb || !path.test(request.path)) continue;
      const answer = await handler(request);
      if (answer) return reply(answer.status, answer.body);
    }
    const { verb, path } = request;
    if (path === '/auth/logout')
      return void response.writeHead(303, { Location: '/', 'Set-Cookie': 'argocd.token=; Path=/' }).end();
    if (path === '/v1/session' && verb === 'POST') {
      const { password } = request.body as { password?: string };
      if (password !== PASSWORD) return reply(401, failure(401, 16, 'Invalid username or password').body);
      const cookie = `argocd.token=${this.session}; Path=/; HttpOnly; SameSite=lax`;
      return reply(200, { token: this.session }, { 'Set-Cookie': cookie });
    }
    const isLoggedIn = (message.headers.cookie ?? '').includes(`argocd.token=${this.session}`);
    if (!isLoggedIn) return this.#answerStranger(path, reply);
    if (message.headers.accept === 'text/event-stream') return this.#openStream(request, response);
    const answer = verb === 'GET' ? this.#read(request) : this.#write(request);
    reply(answer.status, answer.body);
  }

  #answerStranger(path: string, reply: (status: number, body: unknown) => void): void {
    if (path === '/v1/settings') {
      const { uiBannerContent: _, ...settings } = this.#answers.get(path) as Record<string, unknown>;
      reply(200, settings);
    } else if (path === '/version') reply(200, { Version: 'v3.6.7' });
    else if (path === '/v1/session/userinfo') reply(200, {});
    else reply(401, failure(401, 16, 'no session information').body);
  }

  #openStream(request: SeenRequest, response: ServerResponse): void {
    const { path, query } = request;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
    if (path.endsWith('/logs')) {
      const recorded = (this.#recorded(request) ?? []) as { result: LogEntry }[];
      const entries = query.get('follow') === 'true' ? recorded : [...recorded, { result: { last: true } }];
      for (const entry of entries) response.write(`data: ${JSON.stringify(entry)}\n\n`);
      if (entries.at(-1)?.result.last) return void response.end();
    }
    const stream = { path, name: query.get('name'), response };
    this.#streams.add(stream);
    response.on('close', () => this.#streams.delete(stream));
  }

  /** The answer that was recorded for the most of the parameters. */
  #recorded({ path, query }: SeenRequest): unknown {
    let best: unknown;
    let bestCount = -1;
    for (const [key, answer] of this.#answers) {
      const [recordedPath = '', parameters = ''] = key.split('?');
      if (decodeURIComponent(recordedPath) !== decodeURIComponent(path)) continue;
      const wanted = [...new URLSearchParams(parameters)];
      const fits = wanted.every(([name, value]) => query.get(name) === value || name === 'tailLines');
      if (fits && wanted.length > bestCount) {
        best = answer;
        bestCount = wanted.length;
      }
    }
    return best;
  }

  #read(request: SeenRequest): Answer {
    const { path } = request;
    if (path === '/v1/applications')
      return {
        status: 200,
        body: { metadata: { resourceVersion: '1' }, items: [...this.applications.values()] },
      };
    const [, name] = /^\/v1\/applications\/([^/]+)$/.exec(path) ?? [];
    if (name !== undefined) {
      const application = this.applications.get(`${NAMESPACE}/${name}`);
      return application ? { status: 200, body: application } : failure(403, 7, 'permission denied');
    }
    if (path.startsWith('/v1/account/can-i/')) return { status: 200, body: { value: 'yes' } };
    const answer = this.#recorded(request);
    if (answer === undefined) return failure(404, 5, `nothing was recorded for ${path}`);
    const { status, error } = answer as { status?: unknown; error?: unknown };
    return typeof status === 'number' ? { status, body: error } : { status: 200, body: answer };
  }

  #write({ verb, path, body }: SeenRequest): Answer {
    const [, name = '', part] = /^\/v1\/applications\/([^/]+)(\/.*)?$/.exec(path) ?? [];
    if (path === '/v1/applications') return { status: 200, body: this.update(body as Application, 'ADDED') };
    if (name !== '' && part === undefined) {
      const current = this.application(name);
      if (verb === 'DELETE') this.update(current, 'DELETED');
      return { status: 200, body: verb === 'DELETE' ? {} : this.update(body as Application) };
    }
    if (part === '/sync' || part === '/rollback')
      return { status: 200, body: this.update({ ...this.application(name), operation: { sync: {} } }) };
    const project = /^\/v1\/projects(?:\/([^/]+))?$/.exec(path);
    if (project && verb !== 'DELETE')
      return { status: 200, body: this.#saveProject(body as { project: AppProject }) };
    if (path === '/v1/applicationsets') return { status: 200, body: this.#saveSet(body as ApplicationSet) };
    return { status: 200, body: {} };
  }

  #saveProject({ project }: { project: AppProject }): AppProject {
    const url = `/v1/projects/${project.metadata.name}`;
    this.change<{ project: AppProject }>(`${url}/detailed`, (detailed) => ({ ...detailed, project }));
    this.change(url, () => project);
    this.change<{ items: AppProject[] }>('/v1/projects', (list) => ({
      ...list,
      items: replaced(list.items, project),
    }));
    return project;
  }

  #saveSet(set: ApplicationSet): ApplicationSet {
    const saved = { ...set, metadata: { namespace: NAMESPACE, ...set.metadata } };
    this.change(`/v1/applicationsets/${set.metadata.name}?appsetNamespace=${NAMESPACE}`, () => saved);
    this.change<{ items: ApplicationSet[] }>('/v1/applicationsets', (list) => ({
      ...list,
      items: replaced(list.items, saved),
    }));
    return saved;
  }
}

const replaced = <T extends Named>(items: readonly T[], item: T): T[] => [
  ...items.filter(({ metadata }) => metadata.name !== item.metadata.name),
  item,
];
