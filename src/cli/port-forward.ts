/** A local port whose connections end at a port of a pod. */
import { createServer, type Socket } from 'node:net';
import { WebSocket } from 'ws';
import { Transport } from '../cluster/transport.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { getArray, getPath, getString } from '../json/index.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import type { Cli } from './cli.ts';
import { type KubeAccess, openKube } from './kube.ts';

const POD = { group: '', version: 'v1', name: 'pods', namespaced: true };
/** Port of the API server in its pod. */
const SERVER_PORT = 8080;
/** Every channel starts with the number of the port. */
const PORT_BYTES = 2;
const CHANNEL = { data: 0, error: 1 };
const TIMEOUTS = { connectMs: 30_000, tlsHandshakeMs: 10_000, idleMs: 90_000 };

/** Makes the Argo CD server of a cluster reachable and returns the local address. Ends with the command. */
export async function forwardToServer(cli: Cli, signal: AbortSignal): Promise<string> {
  const access = openKube(cli);
  const namespace = cli.options['port-forward-namespace'] || access.namespace;
  const service = { names: [cli.options['server-name']], port: SERVER_PORT };
  return forwardToService(cli, { ...access, namespace }, service, signal);
}

/** Pods of one component of Argo CD. */
export interface ForwardedService {
  /** Values of the label with the name of the component; the first with a pod that is ready counts. */
  readonly names: readonly string[];
  readonly port: number;
}

/** Makes a component of Argo CD reachable and returns the local address. Ends with the command. */
export async function forwardToService(
  cli: Cli,
  access: KubeAccess,
  { names, port }: ForwardedService,
  signal: AbortSignal = cli.signal,
): Promise<string> {
  const pod = await readyPod(access, names.map(selectorFor), signal);
  const { namespace } = access;
  return cli.use(await forwardPort(access, { namespace, pod: nameOf(pod), port })).address;
}

/** The way to a component whose pods may be replaced while the program runs. */
export class ServiceForward implements AsyncDisposable {
  readonly #access: KubeAccess;
  readonly #service: () => Promise<ForwardedService>;
  readonly #signal: AbortSignal;
  #current: { readonly pod: string; readonly address: string } | undefined;
  #finding: Promise<string> | undefined;
  readonly #opened: AsyncDisposable[] = [];

  constructor(access: KubeAccess, service: () => Promise<ForwardedService>, signal: AbortSignal) {
    this.#access = access;
    this.#service = service;
    this.#signal = signal;
  }

  /** A local address that leads to a pod which is ready now. Ask for it before every connection. */
  address(): Promise<string> {
    this.#finding ??= this.#find().finally(() => {
      this.#finding = undefined;
    });
    return this.#finding;
  }

  async #find(): Promise<string> {
    const { names, port } = await this.#service();
    const pod = nameOf(await readyPod(this.#access, names.map(selectorFor), this.#signal));
    if (this.#current?.pod !== pod) {
      const forward = await forwardPort(this.#access, { namespace: this.#access.namespace, pod, port });
      this.#opened.push(forward);
      this.#current = { pod, address: forward.address };
    }
    return this.#current.address;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.allSettled(this.#opened.map((forward) => forward[Symbol.asyncDispose]()));
  }
}

const selectorFor = (name: string): string => `app.kubernetes.io/name=${name}`;

async function readyPod(
  { client, namespace }: KubeAccess,
  selectors: readonly string[],
  signal: AbortSignal,
): Promise<KubernetesObject> {
  for (const labelSelector of selectors) {
    const { items } = await client.list(POD, { namespace, labelSelector, signal });
    const ready = items.find((pod) => getPath(pod, 'status', 'phase') === 'Running' && isReady(pod));
    if (ready !== undefined) return ready;
  }
  throw new ArgoError(
    'NOT_FOUND',
    `cannot find ready pod with selector: [${selectors.join(' ')}] - use the --{component}-name flag in this command or set the environmental variable (Refer to https://argo-cd.readthedocs.io/en/stable/user-guide/environment-variables), to change the Argo CD component name in the CLI`,
  );
}

const isReady = (pod: KubernetesObject): boolean =>
  getArray(pod, 'status', 'conditions').some(
    (condition) => getString(condition, 'type') === 'Ready' && getString(condition, 'status') === 'True',
  );

/** Which port of which pod. */
export interface ForwardTarget {
  readonly namespace: string;
  readonly pod: string;
  readonly port: number;
}

/** Listens on a free port of this computer. Every connection there gets one of its own to the pod. */
export async function forwardPort(
  { connection }: Pick<KubeAccess, 'connection'>,
  target: ForwardTarget,
): Promise<{ readonly address: string } & AsyncDisposable> {
  const transport = new Transport(connection, TIMEOUTS);
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    connectPod(transport, target, socket).catch((error: unknown) =>
      socket.destroy(new ArgoError('UNAVAILABLE', errorMessage(error))),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    address: `127.0.0.1:${port}`,
    [Symbol.asyncDispose]: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      transport.close();
    },
  };
}

async function connectPod(transport: Transport, target: ForwardTarget, socket: Socket): Promise<void> {
  const { agent, credentials } = await transport.prepare();
  const path = `/api/v1/namespaces/${encodeURIComponent(target.namespace)}/pods/${encodeURIComponent(target.pod)}/portforward`;
  const url = transport.url(path, new URLSearchParams({ ports: String(target.port) }));
  // The agent does the encryption.
  url.protocol = 'ws:';
  const { authorization } = credentials;
  const remote = new WebSocket(url, ['v4.channel.k8s.io'], {
    agent,
    headers: {
      Host: transport.server.host,
      ...(authorization !== undefined && { Authorization: authorization }),
    },
    perMessageDeflate: false,
  });
  socket.once('close', () => remote.close());
  remote.on('error', () => socket.destroy());
  remote.once('close', () => socket.end());
  socket.pause();
  remote.once('open', () => {
    socket.on('data', (chunk: Buffer) => {
      socket.pause();
      remote.send(Buffer.concat([Buffer.from([CHANNEL.data]), chunk]), () => socket.resume());
    });
    socket.once('end', () => remote.close());
    socket.resume();
  });
  receive(remote, socket);
}

/** Writes what comes from the pod. The connection ends when the pod reports an error. */
function receive(remote: WebSocket, socket: Socket): void {
  const seen = { [CHANNEL.data]: 0, [CHANNEL.error]: 0 };
  remote.on('message', (data: Buffer) => {
    const channel = data[0] ?? CHANNEL.error;
    const skipped = Math.min(PORT_BYTES - (seen[channel] ?? PORT_BYTES), data.length - 1);
    seen[channel] = (seen[channel] ?? 0) + skipped;
    const content = data.subarray(1 + skipped);
    if (content.length === 0) return;
    if (channel !== CHANNEL.data) {
      remote.close();
      return;
    }
    if (socket.write(content)) return;
    remote.pause();
    socket.once('drain', () => remote.resume());
  });
}
