/**
 * Compares our command line client with the original.
 *
 * A case is a command line with its environment, files, and the answers of the API server. The original's outcomes are
 * recorded in test/fixtures/cli, so the tests also run without it:
 *
 * - `RECORD=1 node --test test/cli/…` runs the original again and rewrites the fixture,
 * - `SEED=7 node --test test/cli/…` generates other random cases and runs the original without touching the fixture.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, it, mock } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mapConcurrent } from '../../../src/async.ts';
import type { CliIo } from '../../../src/cli/io.ts';
import type { Command } from '../../../src/cli/parser/command.ts';
import { runCli, runCommand } from '../../../src/cli/run.ts';
import { isObject, parseJson, stringifyJson } from '../../../src/json/index.ts';
import { FakeApiServer } from '../../cluster/support/fake-api-server.ts';
import { createCertificate } from '../../git/support.ts';
import { translateProtobuf } from './kube-protobuf.ts';
import { type Answers, type Call, type PageAnswer, ScriptedServer } from './scripted-server.ts';

const ORIGINAL = '/opt/oracle/bin/argocd';
const FIXTURES = join(import.meta.dirname, '..', '..', 'fixtures', 'cli');

/** One run of the client. `{server}` and `{home}` in texts stand for the address and the home directory. */
export interface Case {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Files by their path in the home directory, which is also the working directory. */
  readonly files?: Readonly<Record<string, string>>;
  /** The local configuration; `undefined` stands for a login at the server, `null` for none. */
  readonly config?: string | null;
  readonly input?: string;
  /** What the server answers. A function when the answers have a state. */
  readonly answers?: Answers | (() => Answers);
  /** True for a server that only speaks TLS, with a certificate of its own. */
  readonly hasTls?: boolean;
  /** Pages of the server for plain HTTP requests, by their path. */
  readonly pages?: Readonly<Record<string, PageAnswer>>;
  /** Scripts by their path in the home directory, whose `bin` is part of `PATH`. `bin/xdg-open` is the browser. */
  readonly programs?: Readonly<Record<string, string>>;
  /** Access rights of the local configuration. */
  readonly configMode?: number;
  /** Fills a fake cluster. `{kube}` stands for its address, and `.kube/config` leads to it. */
  readonly cluster?: (api: FakeApiServer, address: string) => void;
  /** Texts that stand for others which differ from run to run, such as `{redis}` for an address. */
  readonly places?: () => Readonly<Record<string, string>>;
  /** Files that the command writes, by their path in the home directory. */
  readonly outputs?: readonly string[];
  /** True when the order of the calls is not fixed. */
  readonly isAnyOrder?: boolean;
  /** Methods whose calls are not compared: the original asks for things that ours does not need. */
  readonly otherCalls?: readonly string[];
  /** True to sort the lines of the output and the changes, where the original has a random order. */
  readonly sortsOutput?: boolean;
  /** Changes the output before the comparison, where a difference is intended. */
  readonly edit?: (stdout: string) => string;
  /** The same for the messages. */
  readonly editLog?: (stderr: string) => string;
  /** The commands of another program, whose name is the variable `ARGOCD_BINARY_NAME`. */
  readonly root?: Command;
  /** True to leave out times of day in the output. */
  readonly hidesTimes?: boolean;
}

/** What a run has done. */
export interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The local configuration afterwards. */
  readonly config: string | null;
  readonly calls: readonly Call[];
  /** Changes in the fake cluster. */
  readonly changes?: readonly string[];
  /** What the files of {@link Case.outputs} have; `null` for those that are missing. */
  readonly outputs?: Readonly<Record<string, string | null>>;
}

const TOKEN = 'test-token';

const DEFAULT_CONFIG = `contexts:
- name: test
  server: '{server}'
  user: test
current-context: test
servers:
- plain-text: true
  server: '{server}'
users:
- auth-token: ${TOKEN}
  name: test
`;

/** Messages of the original about how it reads the settings. They say nothing about the command. */
const SETTINGS_LINES = new RegExp(
  `^.*(${[
    'Starting configmap/secret informers',
    'Configmap/secret informer synced',
    'Cluster cache informer synced',
    'Ignore status for all objects',
    'Using diffing customizations to ignore resource updates',
  ].join('|')}).*\\n`,
  'gm',
);

const CONDITION_TIME = /(lastTransitionTime"?: ?")[^"]*/g;

const CONFIG_PATH = '.config/argocd/config';

const KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
- {name: test, cluster: {server: '{kube}'}}
contexts:
- {name: test, context: {cluster: test, user: test, namespace: argocd}}
current-context: test
users:
- {name: test, user: {token: kube-token}}
`;

/** A fake cluster and how to reach it. */
interface Cluster {
  readonly api: FakeApiServer;
  readonly address: string;
  close(): Promise<void>;
}

async function startCluster(fill: NonNullable<Case['cluster']>, isOriginal: boolean): Promise<Cluster> {
  const api = await FakeApiServer.start();
  const { server } = api.connection;
  if (!isOriginal) {
    fill(api, server);
    return { api, address: server, close: () => api.close() };
  }
  const translator = await translateProtobuf(server);
  fill(api, translator.address);
  const close = async (): Promise<void> => {
    await translator.close();
    await api.close();
  };
  return { api, address: translator.address, close };
}

const BROWSER = 'bin/xdg-open';

/** The world of one run: a home directory and a server. */
class World {
  readonly home: string;
  readonly env: Record<string, string>;
  readonly args: string[];
  readonly #item: Case;
  readonly #server: ScriptedServer;
  readonly #cluster: Cluster | undefined;

  private constructor(item: Case, server: ScriptedServer, cluster: Cluster | undefined) {
    this.#item = item;
    this.#server = server;
    this.#cluster = cluster;
    this.home = mkdtempSync(join(tmpdir(), 'argocd-cli-'));
    const config = item.config === undefined ? DEFAULT_CONFIG : item.config;
    const files = {
      ...(config !== null && { [CONFIG_PATH]: config }),
      ...(cluster && { '.kube/config': KUBECONFIG }),
      ...item.files,
    };
    for (const [name, text] of Object.entries(files)) this.#write(name, text, 0o600);
    for (const [name, text] of Object.entries(item.programs ?? {})) this.#write(name, text, 0o700);
    if (item.configMode !== undefined) chmodSync(join(this.home, CONFIG_PATH), item.configMode);
    const env = Object.entries(item.env ?? {}).map(([name, value]) => [name, this.#fill(value)]);
    this.env = {
      HOME: this.home,
      PATH: `${this.home}/bin:/usr/bin:/bin`,
      TZ: 'UTC',
      ...Object.fromEntries(env),
    };
    this.args = item.args.map((arg) => this.#fill(arg));
  }

  static async open(item: Case, isOriginal: boolean): Promise<World> {
    const { answers = {} } = item;
    const all = typeof answers === 'function' ? answers() : answers;
    const cluster = item.cluster && (await startCluster(item.cluster, isOriginal));
    const tls = item.hasTls === true ? createCertificate('localhost') : undefined;
    return new World(item, await ScriptedServer.start(all, { tls, pages: item.pages }), cluster);
  }

  get input(): string {
    return this.#item.input ?? '';
  }

  #write(name: string, text: string, mode: number): void {
    const path = join(this.home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.#fill(text), { mode });
  }

  #fill(text: string): string {
    const places = Object.entries(this.#item.places?.() ?? {});
    return places
      .reduce((filled, [place, value]) => filled.replaceAll(place, value), text)
      .replaceAll('{server}', this.#server.address)
      .replaceAll('{home}', this.home)
      .replaceAll('{kube}', this.#cluster?.address ?? '');
  }

  #normal(text: string): string {
    const places = Object.entries(this.#item.places?.() ?? {});
    const general = places
      .reduce((shown, [place, value]) => shown.replaceAll(value, place), text)
      .replaceAll(this.#server.address, '{server}')
      .replaceAll(this.home, '{home}')
      .replaceAll(this.#cluster?.address ?? '{kube}', '{kube}')
      .replace(/time="[^"]*"/g, 'time="…"')
      .replace(/"time":"[^"]*"/g, '"time":"…"')
      .replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /gm, '… ')
      .replace(/\[\d{4}\]/g, '[…]')
      .replace(/\b(state|nonce|code_challenge|code_verifier)=[^&\s]+/g, '$1=…')
      .replace(SETTINGS_LINES, '')
      .replace(/ at \S+, duration: \S+/g, ' at …, duration: …');
    return this.#item.hidesTimes === true ? general.replace(/(?<!\d)\d\d:\d\d:\d\d(?!\d)/g, '…') : general;
  }

  outcome(status: number, stdout: string, stderr: string): Outcome {
    const path = join(this.home, CONFIG_PATH);
    if (this.#item.configMode !== undefined) chmodSync(path, 0o600);
    // The original asks for the version at the start of every connection, and opens several. We need only one.
    const others = ['VersionService/Version', ...(this.#item.otherCalls ?? [])];
    const asked = this.#server.calls.filter(([method]) => !others.includes(method));
    const calls = asked.map((call): Call => {
      const [method, metadata, ...requests] = call;
      return [method, this.#normal(metadata), ...requests.map((request) => this.#normal(request))];
    });
    if (this.#item.isAnyOrder === true)
      calls.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    return {
      status,
      stdout: this.#output(this.#normal(stdout)),
      stderr: (this.#item.editLog ?? String)(this.#normal(stderr)),
      config: existsSync(path) ? this.#normal(readFileSync(path, 'utf8')) : null,
      calls,
      ...(this.#cluster && { changes: this.#sorted(this.#changes(this.#cluster.api)) }),
      ...(this.#item.outputs && { outputs: this.#outputs(this.#item.outputs) }),
    };
  }

  #output(text: string): string {
    const { edit = (output) => output } = this.#item;
    return this.#sorted(edit(text).split('\n')).join('\n');
  }

  #sorted(lines: string[]): string[] {
    return this.#item.sortsOutput ? lines.sort() : lines;
  }

  #outputs(names: readonly string[]): Record<string, string | null> {
    const read = (name: string): string | null => {
      const path = join(this.home, name);
      return existsSync(path)
        ? this.#normal(readFileSync(path, 'utf8').replace(CONDITION_TIME, '$1…'))
        : null;
    };
    return Object.fromEntries(names.map((name) => [name, read(name)]));
  }

  #changes(cluster: FakeApiServer): string[] {
    const writes = cluster.requests.filter(({ method }) => method !== 'GET');
    return writes.map(({ method, path, query, body }) => {
      const content = body === '' ? '' : ` ${stringifyJson(withoutEmpty(parseJson(body)))}`;
      const change = `${method} ${path}?${query}${content}`;
      return this.#normal(
        change
          // The original leaves it out of some objects, and the server ignores it anyway.
          .replace(/"creationTimestamp":"[^"]*",?/g, '')
          .replace(/"(uid|auth)":"[^"]*"/g, '"$1":"…"'),
      );
    });
  }

  async close(): Promise<void> {
    await this.#cluster?.close();
    await this.#server.close();
    // A browser may still write to it.
    rmSync(this.home, { recursive: true, force: true, maxRetries: 20 });
  }
}

/** Go writes some empty fields that mean nothing. */
function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (!isObject(value)) return value;
  const fields = Object.entries(value).map(([name, item]) => [name, withoutEmpty(item)] as const);
  return Object.fromEntries(
    fields
      .filter(([, item]) => item !== null && !(isObject(item) && Object.keys(item).length === 0))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

async function inWorld(
  item: Case,
  isOriginal: boolean,
  run: (world: World) => Promise<Outcome>,
): Promise<Outcome> {
  const world = await World.open(item, isOriginal);
  try {
    return await run(world);
  } finally {
    await world.close();
  }
}

/** Runs the original program. */
const runOriginal = (item: Case): Promise<Outcome> => inWorld(item, true, original);

async function original(world: World): Promise<Outcome> {
  const child = spawn(ORIGINAL, world.args, { cwd: world.home, env: world.env, timeout: 60_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
  child.stdin.on('error', () => {});
  child.stdin.end(world.input);
  const status = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? -1));
  });
  return world.outcome(status, stdout, stderr);
}

/** Collects what is written to it. */
export class TextSink extends Writable {
  text = '';

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString('utf8');
    done();
  }
}

/** The surroundings of a run in this process. */
export function testIo(options: Partial<CliIo> & { input?: string } = {}): CliIo & {
  stdout: TextSink;
  stderr: TextSink;
} {
  const { input = '', ...rest } = options;
  return {
    stdin: Readable.from(input === '' ? [] : [Buffer.from(input)]),
    env: {},
    cwd: tmpdir(),
    isInputTerminal: false,
    isOutputTerminal: false,
    isErrorTerminal: false,
    signal: new AbortController().signal,
    openBrowser: async () => {},
    ...rest,
    stdout: new TextSink(),
    stderr: new TextSink(),
  };
}

/** Runs our client in this process. */
export const runOurs = (item: Case): Promise<Outcome> =>
  inWorld(item, false, async (world) => {
    let browser: Promise<unknown> = Promise.resolve();
    const openBrowser = async (url: string): Promise<void> => {
      if (item.programs?.[BROWSER] === undefined) return;
      const file = join(world.home, BROWSER);
      browser = once(spawn(file, [url], { env: world.env, cwd: world.home, stdio: 'ignore' }), 'close');
    };
    const io = testIo({ env: world.env, cwd: world.home, input: world.input, openBrowser });
    const { root } = item;
    const status = await (root === undefined
      ? runCli(world.args, io)
      : runCommand({ root: () => root, args: world.args, io, showsUsage: true }));
    await browser;
    return world.outcome(status, io.stdout.text, io.stderr.text);
  });

interface Recording {
  readonly casesSha256: string;
  /** Time of the recording: ages in outputs depend on it. */
  readonly recordedAt: number;
  readonly outcomes: readonly Outcome[];
}

const hashOf = (cases: readonly (readonly [string, Case])[]): string =>
  createHash('sha256')
    .update(JSON.stringify(cases, (_, value: unknown) => (typeof value === 'function' ? 'function' : value)))
    .digest('hex');

async function recordingFor(name: string, cases: readonly (readonly [string, Case])[]): Promise<Recording> {
  const file = join(FIXTURES, `${name}.json.gz`);
  const casesSha256 = hashOf(cases);
  if (process.env.RECORD || process.env.SEED) {
    const recordedAt = Date.now();
    const outcomes = await mapConcurrent(cases, 2, ([, item]) => runOriginal(item));
    const recording = { casesSha256, recordedAt, outcomes };
    if (process.env.RECORD) writeFileSync(file, gzipSync(JSON.stringify(recording), { level: 9 }));
    return recording;
  }
  if (!existsSync(file)) throw new Error(`missing fixture ${file}: run the test with RECORD=1`);
  const recording = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as Recording;
  if (recording.casesSha256 !== casesSha256)
    throw new Error(
      `the cases of ${name} changed since the fixture was recorded: run the test with RECORD=1`,
    );
  return recording;
}

/** The recordings were made by root, who may read and write files that others may not. */
const needsRoot = ({ configMode = 0o600 }: Case): boolean =>
  (configMode & 0o600) !== 0o600 && process.getuid?.() !== 0 && !process.env.SEED;

/** Messages name the DNS server of the computer. */
const comparable = (outcome: Outcome | undefined): unknown =>
  JSON.parse(JSON.stringify(outcome ?? null).replace(/(lookup \S+ on )\S+?:53:/g, '$1{dns}:53:'));

/** Defines one test per case: our client must do the same as the original. */
export function compareWithOriginal(
  name: string,
  cases: Readonly<Record<string, Case>>,
  { skip = false }: { skip?: string | false } = {},
): void {
  const list = Object.entries(cases);
  describe(name, { skip }, () => {
    let recording: Promise<Recording> | undefined;
    list.forEach(([title, item], index) => {
      it(title, { skip: needsRoot(item) && 'was recorded by root' }, async () => {
        recording ??= recordingFor(name, list);
        const { recordedAt, outcomes } = await recording;
        // The certificate of the server is made now, so it is not valid at the time of the recording.
        const now = item.hasTls === true ? Date.now() + 1000 : recordedAt;
        mock.timers.enable({ apis: ['Date'], now });
        try {
          assert.deepEqual(comparable(await runOurs(item)), comparable(outcomes[index]));
        } finally {
          mock.timers.reset();
        }
      });
    });
  });
}
