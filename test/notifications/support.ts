/** Runs the notifications engine in the same surroundings as the oracle does. */
import { once } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import type { Application, AppProject } from '../../src/api/types.ts';
import { ArgoError, errorMessage } from '../../src/errors.ts';
import type { Logger } from '../../src/log.ts';
import { NotificationsApi } from '../../src/notifications/api.ts';
import type {
  AppDetails,
  ArgocdService,
  RepoServerQueriesOptions,
} from '../../src/notifications/argocd-service.ts';
import type { HttpSettings } from '../../src/notifications/http.ts';
import type { Destination } from '../../src/notifications/services/service.ts';

export const ORACLE = '/opt/oracle/bin/oracle-notifications';

/** What surrounds an application. */
export interface World {
  data: Record<string, string>;
  secret?: Record<string, string>;
  namespace?: string;
  selfService?: boolean;
  commits?: Record<string, { message: string; author: string; date: string; tags: string[] }>;
  details?: AppDetails;
  projects?: Record<string, object>;
  app: object;
}

/** The world in the notation of the oracle. */
export function forOracle(world: World): object {
  const { details, ...others } = world;
  if (!details) return others;
  const { helmParameterOverrides, helm, ...rest } = details;
  return {
    ...others,
    details: { ...rest, ...(helm ? { helm: { helmAppSpec: helm, helmParameterOverrides } } : {}) },
  };
}

export interface LogLine {
  level: string;
  msg: string;
}

/** A logger that keeps everything but debug messages. */
export function recordingLogger(lines: LogLine[]): Logger {
  const add = (level: string) => (msg: string) => void lines.push({ level, msg });
  const logger: Logger = {
    debug: () => undefined,
    info: add('info'),
    warn: add('warning'),
    error: add('error'),
    with: () => logger,
  };
  return logger;
}

export const serviceOf = ({ commits = {}, details, projects = {} }: World): ArgocdService => ({
  async getCommitMetadata(repoUrl, revision, project) {
    const commit = commits[revision];
    if (!commit) {
      throw new ArgoError('NOT_FOUND', `revision ${revision} of ${repoUrl} in project ${project} not found`);
    }
    return { ...commit, date: new Date(commit.date) };
  },
  async getAppDetails(app) {
    if (!details) throw new ArgoError('NOT_FOUND', `no details of ${app.metadata.name}`);
    return details;
  },
  async getAppProject(name) {
    const project = projects[name];
    if (!project) {
      throw new ArgoError('NOT_FOUND', `cannot get application project project ${name} not found`);
    }
    return project as AppProject;
  },
});

/** The same answers, as the repo server and the settings of Argo CD would give them. */
export function repositoriesOf(world: World): Omit<RepoServerQueriesOptions, 'getProject'> {
  const service = serviceOf(world);
  const { signal } = new AbortController();
  return {
    database: {
      getRepository: async (repo, project) => ({ repo, project }),
      listHelmRepositories: async () => [],
    },
    settings: {
      getKustomizeSettings: () => ({ BuildOptions: '', BinaryPath: '', Versions: [] }),
      getHelmSettings: () => ({ ValuesFileSchemes: [] }),
    },
    repoServer: {
      async getRevisionMetadata({ repo, revision = '' }) {
        const { date, ...commit } = await service.getCommitMetadata(
          repo?.repo ?? '',
          revision,
          repo?.project ?? '',
          signal,
        );
        return { ...commit, date: date.toISOString(), tags: [...commit.tags] };
      },
      async getAppDetails() {
        const { type = '', helm = {} } = world.details ?? {};
        return { type, helm };
      },
    },
  };
}

const noNetwork: HttpSettings['connect'] = async () => {
  throw new ArgoError('UNAVAILABLE', 'no network in this test');
};

/** The engine for a world. */
export function apiOf(
  world: World,
  { logs = [], connect: open = noNetwork }: { logs?: LogLine[]; connect?: HttpSettings['connect'] } = {},
): NotificationsApi {
  const { data, secret = {}, namespace = '', selfService = false } = world;
  const logger = recordingLogger(logs);
  return new NotificationsApi(
    { namespace, data: new Map(Object.entries(data)) },
    { namespace, data: new Map(Object.entries(secret)) },
    {
      logger,
      service: serviceOf(world),
      hasSelfService: selfService,
      now: Date.now,
      http: { logger, env: {}, connect: open },
    },
  );
}

export const appOf = (world: World): Application => world.app as Application;

/** The result, or the error in the notation of the oracle. */
export async function answerOf(run: () => Promise<unknown>): Promise<OracleAnswer> {
  try {
    return { result: await run() };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** An answer of the fake server. */
export interface FakeResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

/** A request as it came over the wire. */
export interface RecordedRequest {
  host: string;
  raw: string;
}

/** Takes the requests to all hosts, and records them in the notation of the oracle. */
export class FakeNetwork {
  readonly requests: RecordedRequest[] = [];
  readonly #responses: FakeResponse[];
  readonly #server: Server;
  readonly #urls = new Map<number, URL>();

  constructor(responses: readonly FakeResponse[] = []) {
    this.#responses = [...responses];
    this.#server = createServer((socket) => void this.#serve(socket).catch(() => socket.destroy()));
    this.#server.listen(0, '127.0.0.1');
  }

  readonly connect = async (url: URL): Promise<Socket> => {
    if (!this.#server.listening) await once(this.#server, 'listening');
    const address = this.#server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const socket = connect(address.port, '127.0.0.1');
    await once(socket, 'connect');
    this.#urls.set(socket.localPort ?? 0, url);
    return socket;
  };

  async #serve(socket: Socket): Promise<void> {
    socket.on('error', () => undefined);
    let data = Buffer.alloc(0);
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) continue;
      const length = Number(/^content-length: (\d+)/im.exec(data.toString('latin1', 0, end))?.[1] ?? 0);
      if (data.length < end + 4 + length) continue;
      this.#record(socket, data.toString('utf8'));
      const { status = 200, headers = {}, body = '' } = this.#next();
      const fields = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
      socket.end(
        `HTTP/1.1 ${status} Status\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${fields.join('')}\r\n${body}`,
      );
    }
  }

  /** The last answer is repeated. */
  #next(): FakeResponse {
    const [response = {}] = this.#responses;
    if (this.#responses.length > 1) this.#responses.shift();
    return response;
  }

  #record(socket: Socket, raw: string): void {
    const url = this.#urls.get(socket.remotePort ?? 0);
    if (!url) throw new Error('unknown connection');
    if (url.protocol === 'https:') {
      this.requests.push({ host: `${url.hostname}:${url.port || 443}`, raw });
    } else {
      // The oracle sends these requests through a proxy, which has the whole address in the first line.
      const [, method = '', path = ''] = /^(\S+) (\S+)/.exec(raw) ?? [];
      const target = `http://${url.host}${path}`;
      this.requests.push({
        host: `plain:${target}`,
        raw: `${method} ${target}${raw.slice(method.length + path.length + 1)}`,
      });
    }
  }

  async close(): Promise<void> {
    this.#server.close();
    await once(this.#server, 'close');
  }
}

/** The world of most tests: one application with everything a template may ask for. */
export const guestbook = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: {
    name: 'guestbook',
    namespace: 'argocd',
    generation: 1234567,
    labels: { team: 'blue', tier: 'web' },
    annotations: { note: 'a <b> & "c"\nd' },
  },
  spec: {
    project: 'default',
    source: {
      repoURL: 'https://github.com/example/guestbook.git',
      path: 'apps/guestbook',
      targetRevision: 'HEAD',
    },
    destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
  },
  status: {
    sync: { status: 'Synced', revision: '0123456789abcdef0123456789abcdef01234567' },
    health: { status: 'Healthy' },
    operationState: {
      phase: 'Succeeded',
      message: 'successfully synced (all tasks run)',
      startedAt: '2024-05-01T10:00:00Z',
      finishedAt: '2024-05-01T10:01:00Z',
      operation: { retry: { limit: 5 } },
      syncResult: { revision: '0123456789abcdef0123456789abcdef01234567', source: { repoURL: 'x' } },
    },
  },
};

/** What the repo server and the API server know about it. */
export const surroundings = {
  secret: { token: 'x"y', empty: '' },
  commits: {
    '0123456789abcdef0123456789abcdef01234567': {
      message: 'Fix <b> & "c"\n\nMore ✓',
      author: 'Example Person <person@example.com>',
      date: '2024-04-30T23:59:58Z',
      tags: ['v1.0.0', 'latest'],
    },
    none: { message: '', author: '', date: '0001-01-01T00:00:00Z', tags: [] },
  },
  details: {
    type: 'Helm',
    helm: {
      name: 'guestbook',
      valueFiles: ['values.yaml', 'values-prod.yaml'],
      values: 'a: 1\n',
      parameters: [
        { name: 'image.tag', value: '1.0', forceString: true },
        { name: 'replicas', value: '3' },
      ],
      fileParameters: [{ name: 'config', path: 'files/config.txt' }],
    },
    helmParameterOverrides: [{ name: 'replicas', value: '5' }],
  },
  projects: {
    default: {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'AppProject',
      metadata: {
        name: 'default',
        namespace: 'argocd',
        annotations: { channel: 'project-channel' },
        generation: 3,
      },
      spec: { sourceRepos: ['*'], description: 'd' },
    },
  },
} satisfies Partial<World>;

export const CONTEXT = 'argocdUrl: https://argocd.example.com\nenvironment: test\nlimit: 5';

/** The name that destinations use for a service with the key `service.<key>`. */
export const serviceName = (key: string): string => key.split('.').at(-1) ?? key;

/** The world of a service with one template. */
export const serviceWorld = (
  key: string,
  settings: unknown,
  template: unknown = { message: 'message' },
): World => ({
  ...surroundings,
  app: guestbook,
  data: { [`service.${key}`]: JSON.stringify(settings), 'template.t': JSON.stringify(template) },
});

/** Sends a notification with the template `t` some times. Returns the requests, and the error if there was one. */
export async function sendAll(
  world: World,
  destination: Destination,
  responses: readonly FakeResponse[] = [],
  times = 0,
): Promise<{ requests: RecordedRequest[]; error?: string }> {
  const network = new FakeNetwork(responses);
  const { requests } = network;
  try {
    const api = apiOf(world, { connect: network.connect });
    for (let i = 0; i <= times; i++) {
      await api.send(appOf(world), ['t'], destination, AbortSignal.timeout(15_000));
    }
    return { requests };
  } catch (error) {
    return { requests, error: errorMessage(error) };
  } finally {
    await network.close();
  }
}
