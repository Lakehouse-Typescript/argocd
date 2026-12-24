/**
 * Plays requests against the original API server and ours with the same applications, like `test/server/scene.ts` does
 * for everything else, and compares the answers and what is left in the cluster.
 *
 * Applications need more than other objects: a cluster to be deployed to, which is the same one here, and a repository.
 * Texts of a scene have `<cluster>` and other places for their addresses. `RECORD=1` asks the original again and stores
 * its answers in `test/fixtures/server-application`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request as sendRequest } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { sleep } from '../../../src/async.ts';
import { parseJson, stringifyJson } from '../../../src/json/index.ts';
import type { KubernetesObject } from '../../../src/kube/types.ts';
import { RpcClient, RpcError } from '../../../src/rpc/index.ts';
import type { ApiServer } from '../../../src/server/api-server.ts';
import { applicationParts } from '../../../src/server/parts.ts';
import { BUILT_IN_RESOURCES } from '../../cluster/support/built-in-resources.ts';
import {
  type FakeAnswer,
  FakeApiServer,
  type RecordedRequest,
} from '../../cluster/support/fake-api-server.ts';
import { configMapOf, secretOf } from '../../settings/fake-source.ts';
import { startJsonProxy } from './json-proxy.ts';
import {
  type Home,
  type Installation,
  NAMESPACE,
  SIGNATURE,
  type Step,
  send,
  startOriginal,
  startOurs,
  tokenOf,
} from './programs.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', 'fixtures', 'server-application');
const PASSWORD_HASH = '$2b$04$vlalcoPC4EoWBmE.9y/SZ.3Wi9AMWVWGC2K87OKtiEORN76GZHVXy';

/** The digest depends on the tar and gzip versions used to build the test archive. */
function stableChecksum(answer: Answer): Answer {
  const body = answer.body;
  if (body === null || typeof body !== 'object' || !('message' in body) || typeof body.message !== 'string')
    return answer;
  return {
    ...answer,
    body: {
      ...body,
      message: body.message.replace(
        /file checksum validation error: calc [a-f0-9]{64}/,
        'file checksum validation error: calc <sha256>',
      ),
    },
  };
}

const RESOURCES = [
  ...BUILT_IN_RESOURCES,
  ...(
    [
      ['applications', 'Application'],
      ['applicationsets', 'ApplicationSet'],
      ['appprojects', 'AppProject'],
    ] as const
  ).map(([name, kind]) => ({ group: 'argoproj.io', version: 'v1alpha1', name, kind, namespaced: true })),
];

/** An answer in a form that can be compared. */
export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** A request, or one for a stream with others that are sent while it is open. */
export interface ApplicationStep extends Step {
  readonly during?: readonly Step[];
  /** Uses gRPC instead of a request to `path`, for what the REST API cannot do. */
  readonly call?: (client: RpcClient, places: Places) => Promise<unknown>;
}

/** An installation with applications and what happens to it. */
export interface ApplicationScene extends Installation {
  /** Data of `argocd-cm`. */
  readonly config?: Record<string, string>;
  /** More data of `argocd-secret`. */
  readonly secret?: Record<string, string>;
  /** Data of `argocd-rbac-cm`. */
  readonly rbac?: Record<string, string>;
  readonly objects?: readonly KubernetesObject[];
  /** Names and addresses of more clusters. */
  readonly clusters?: Readonly<Record<string, string>>;
  readonly steps: readonly ApplicationStep[];
  /** Answers requests in place of the cluster. */
  readonly intercept?: (request: RecordedRequest, cluster: FakeApiServer) => FakeAnswer | undefined;
  /** Does what the controller would do; called every few milliseconds. */
  readonly control?: (cluster: FakeApiServer) => void;
  /** Addresses that differ in every run, by the text that stands for them, such as `<repo>`. */
  readonly places?: Places;
}

interface Outcome {
  readonly answers: Answer[];
  readonly objects: Record<string, KubernetesObject[]>;
}

/** Addresses by the texts that stand for them. */
export type Places = Readonly<Record<string, string>>;

const withPlaces = <T>(value: T, places: Places): T => {
  let text = JSON.stringify(value);
  for (const [name, place] of Object.entries(places)) {
    text = text.replaceAll(name, place).replaceAll(encodeURIComponent(name), encodeURIComponent(place));
  }
  return parseJson(text) as T;
};

/** Replaces what is different in every run. */
function stable<T>(value: T, places: Places): T {
  let text = stringifyJson(value);
  for (const [name, place] of Object.entries(places)) text = text.replaceAll(place, name);
  text = text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/20[2-9]\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (time) => (time < '2026' ? time : '<time>'))
    .replace(/("resourceVersion"):"\d+"/g, '$1:"<version>"')
    .replace(/argocd-test-\w{6}/g, 'argocd-test-<random>')
    // Jobs have the minute in which they start in their name.
    .replace(/("name":"[a-z-]+-)\d{10}"/g, '$1<minute>"')
    // The name that a program gives itself in its requests.
    .replace(/(manager\\*":\\*")argocd-(?:typescript|server)/g, '$1argocd');
  return parseJson(text) as T;
}

function worldOf({
  config = {},
  secret = {},
  rbac = {},
  objects = [],
}: ApplicationScene): KubernetesObject[] {
  const own = [
    configMapOf('argocd-cm', { url: 'https://argocd.example.com', ...config }),
    configMapOf('argocd-rbac-cm', rbac),
    configMapOf('argocd-ssh-known-hosts-cm', { ssh_known_hosts: '' }),
    configMapOf('argocd-tls-certs-cm', {}),
    configMapOf('argocd-gpg-keys-cm', {}),
    secretOf(
      'argocd-secret',
      {
        'admin.password': PASSWORD_HASH,
        'admin.passwordMtime': '2020-01-01T00:00:00Z',
        'server.secretkey': SIGNATURE,
        ...secret,
      },
      { 'app.kubernetes.io/part-of': 'argocd' },
    ),
  ];
  return [...own, ...objects].map((object) => ({
    ...object,
    metadata: { namespace: NAMESPACE, creationTimestamp: '2024-01-01T00:00:00Z', ...object.metadata },
  }));
}

async function startCluster(
  t: TestContext,
  scene: ApplicationScene,
  isForOriginal: boolean,
): Promise<{ cluster: FakeApiServer; places: Places; home: Home }> {
  const cluster = await FakeApiServer.start(RESOURCES);
  t.after(() => cluster.close());
  const { server } = cluster.connection;
  const address = isForOriginal ? await startJsonProxy(t, server) : server;
  const places = { ...scene.places, '<cluster>': address };
  cluster.put({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAMESPACE } });
  cluster.requireNamespaces = false;
  for (const object of withPlaces(worldOf(scene), places)) cluster.put(object);
  const clusters = withPlaces({ fake: '<cluster>', ...scene.clusters }, places);
  for (const [name, server] of Object.entries(clusters)) {
    const connection = { name, server, config: '{"tlsClientConfig":{}}' };
    const secret = secretOf(`cluster-${name}`, connection, { 'argocd.argoproj.io/secret-type': 'cluster' });
    cluster.put({ ...secret, metadata: { namespace: NAMESPACE, ...secret.metadata } });
  }
  const { intercept, control } = scene;
  if (intercept) cluster.intercept = (request) => intercept(request, cluster);
  if (control) {
    const timer = setInterval(() => control(cluster), 5);
    t.after(() => clearInterval(timer));
  }
  return { cluster, places, home: { connection: { ...cluster.connection, server: address } } };
}

/** Reads a stream while other requests are sent. */
async function sendDuring(url: string, step: ApplicationStep): Promise<Buffer> {
  const { hostname, port } = new URL(url);
  const headers = {
    ...(step.as !== undefined && { authorization: `Bearer ${tokenOf(step.as)}` }),
    ...step.headers,
  };
  const chunks: Buffer[] = [];
  const request = sendRequest({ hostname, port, path: step.path, agent: false, headers });
  request.on('response', (response) => {
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('error', () => undefined);
  });
  request.on('error', () => undefined);
  request.end();
  await sleep(300);
  for (const other of step.during ?? []) {
    await send(url, other);
    await sleep(150);
  }
  request.destroy();
  return Buffer.concat(chunks);
}

/** What a gRPC call returns, or its error. */
async function answerOf(
  url: string,
  { as }: Step,
  call: NonNullable<ApplicationStep['call']>,
  places: Places,
): Promise<unknown> {
  const client = new RpcClient({
    address: new URL(url).host,
    tls: false,
    ...(as !== undefined && { metadata: { token: tokenOf(as) } }),
  });
  try {
    return await call(client, places);
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    return { code: error.status, message: error.message };
  } finally {
    await client.close();
  }
}

/** Sends all requests, one after the other. */
async function play(
  url: string,
  scene: ApplicationScene,
  cluster: FakeApiServer,
  places: Places,
): Promise<Outcome> {
  const known = { ...places, '<server>': url };
  const answers: Answer[] = [];
  for (const { call, ...rest } of scene.steps) {
    if (call !== undefined) {
      answers.push(stable({ status: 0, headers: {}, body: await answerOf(url, rest, call, known) }, known));
      continue;
    }
    const step: ApplicationStep = withPlaces(rest, places);
    if (step.during !== undefined) {
      const text = (await sendDuring(url, step)).toString('utf8');
      answers.push(stable({ status: 200, headers: {}, body: linesOf(text) }, known));
      continue;
    }
    const { status, headers, body } = await send(url, step);
    const text = body.toString('utf8');
    const type = String(headers['content-type']);
    const isJson = type.startsWith('application/json') && text !== '';
    answers.push(
      stable({ status, headers: { 'content-type': type }, body: isJson ? linesOf(text) : text }, known),
    );
    // Informers take a moment to see a change.
    if (step.method !== undefined && step.method !== 'GET') await sleep(60);
  }
  // Some things are written after the answer.
  await sleep(100);
  const objects: Record<string, KubernetesObject[]> = {};
  for (const [apiVersion, kinds] of [
    ['v1', ['Event', 'ConfigMap', 'Pod', 'Secret']],
    ['apps/v1', ['Deployment']],
    ['batch/v1', ['Job', 'CronJob']],
    ['argoproj.io/v1alpha1', ['Application', 'ApplicationSet']],
  ] as const)
    for (const kind of kinds)
      objects[kind] = sorted(stable(cluster.list(apiVersion, kind).map(comparable), known));
  return { answers, objects };
}

/** The value of a text, or a list for the messages of a stream. */
function linesOf(text: string): unknown {
  try {
    const value = parseJson(text) as { actions?: { name: string }[] };
    // The original has these in random order.
    if (Array.isArray(value.actions)) value.actions.sort((a, b) => (a.name < b.name ? -1 : 1));
    return value;
  } catch {
    const lines = text.split('\n').filter((line) => line !== '');
    return lines.map((line) => parseJson(line));
  }
}

/** Objects in a fixed order, as events have random names. */
const sorted = (objects: KubernetesObject[]): KubernetesObject[] =>
  objects
    .map((object) => ({ object, text: stringifyJson(object) }))
    .sort((a, b) => (a.text < b.text ? -1 : 1))
    .map(({ object }) => object);

/** The values of a secret as texts, so that addresses in them can be found. */
const textsOf = ({ kind, data }: KubernetesObject): KubernetesObject => ({
  data:
    kind !== 'Secret'
      ? data
      : Object.fromEntries(
          Object.entries(data as Record<string, string>).map(([key, value]) => [
            key,
            Buffer.from(value, 'base64').toString('utf8'),
          ]),
        ),
});

/** An object without what the cluster adds. */
function comparable(object: KubernetesObject): KubernetesObject {
  const {
    managedFields: _,
    uid: _uid,
    resourceVersion: _version,
    generation: _generation,
    ...metadata
  } = object.metadata ?? {};
  if (object.kind !== 'Event')
    return { ...object, metadata, ...(object.data !== undefined && textsOf(object)) };
  const { name: _name, ...rest } = metadata;
  const {
    uid: _other,
    resourceVersion: _seen,
    ...involvedObject
  } = object.involvedObject as Record<string, unknown>;
  return { ...object, metadata: rest, involvedObject };
}

/** What the original does in a scene, recorded or live. */
async function originalOutcome(t: TestContext, name: string, scene: ApplicationScene): Promise<Outcome> {
  const file = join(FIXTURES, `${name}.json.gz`);
  const { options: _, places: _places, control, intercept, prepare, ...rest } = scene;
  const calls = scene.steps.map(({ call }) => call);
  const described = stringifyJson({ ...rest, code: [control, intercept, prepare, ...calls].map(String) });
  const sceneSha256 = createHash('sha256').update(described).digest('hex');
  if (process.env['RECORD']) {
    const { cluster, places, home } = await startCluster(t, scene, true);
    const url = await startOriginal(t, { ...scene, prepare: preparedWith(scene, places) }, home);
    const outcome = await play(url, scene, cluster, places);
    writeFileSync(file, gzipSync(stringifyJson({ sceneSha256, outcome }), { level: 9 }));
    return outcome;
  }
  if (!existsSync(file)) throw new Error(`missing fixture ${file}: run the test with RECORD=1`);
  const recording = parseJson(gunzipSync(readFileSync(file)).toString('utf8')) as {
    sceneSha256: string;
    outcome: Outcome;
  };
  if (recording.sceneSha256 !== sceneSha256)
    throw new Error(`the scene ${name} changed since the fixture was recorded: run the test with RECORD=1`);
  return recording.outcome;
}

/** Fills the cache with the addresses in place. */
const preparedWith =
  ({ prepare }: ApplicationScene, places: Places): Installation['prepare'] =>
  async (state) =>
    await prepare?.(
      new Proxy(state, {
        get(target, name) {
          const method: unknown = Reflect.get(target, name);
          if (typeof method !== 'function') return method;
          return (...args: unknown[]) => Reflect.apply(method, target, withPlaces(args, places)) as unknown;
        },
      }),
    );

/** Starts our server for a scene. */
export async function startScene(
  t: TestContext,
  scene: ApplicationScene,
): Promise<{ url: string; server: ApiServer; cluster: FakeApiServer; places: Places }> {
  const { cluster, places, home } = await startCluster(t, scene, false);
  const options = {
    parts: applicationParts({ enableProxyExtension: true, ...scene.options, env: {} }),
    ...scene.options,
  };
  const ours = await startOurs(t, { ...scene, options, prepare: preparedWith(scene, places) }, home);
  return { ...ours, cluster, places };
}

/**
 * Plays a scene with both servers and compares everything. `adjust` changes what the original does to what we want
 * to do instead; each use needs a reason.
 */
export async function compareApplications(
  t: TestContext,
  name: string,
  scene: ApplicationScene,
  adjust: (answer: Answer, step: ApplicationStep) => Answer = (answer) => answer,
): Promise<void> {
  const expected = await originalOutcome(t, name, scene);
  const { url, cluster, places } = await startScene(t, scene);
  const actual = await play(url, scene, cluster, places);
  const problems: string[] = [];
  const check = (what: string, ours: unknown, theirs: unknown): void => {
    try {
      assert.deepEqual(ours, theirs);
    } catch (error) {
      problems.push(`${what}\n${(error as Error).message}`);
    }
  };
  for (const [index, step] of scene.steps.entries()) {
    const theirs = expected.answers[index];
    assert.ok(theirs);
    const { as = 'nobody', method = 'GET', path } = step;
    check(
      `${index}: ${method} ${path} as ${as}`,
      stableChecksum(actual.answers[index]!),
      stableChecksum(adjust(theirs, step)),
    );
  }
  for (const [kind, objects] of Object.entries(expected.objects)) check(kind, actual.objects[kind], objects);
  assert.equal(problems.length, 0, `\n${problems.length} differences\n${problems.join('\n\n')}`);
}
