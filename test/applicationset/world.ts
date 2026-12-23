/** Runs the same scenarios as the operation `world` of the Go oracle, with everything outside in memory. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type IncomingMessage, request } from 'node:http';
import { text } from 'node:stream/consumers';
import { setImmediate } from 'node:timers/promises';
import type { ApplicationSet, ApplicationsSyncPolicy, Repository } from '../../src/api/types.ts';
import { ControllerMetrics } from '../../src/applicationset/controller/metrics.ts';
import { ControllerObjects } from '../../src/applicationset/controller/objects.ts';
import { Reconciler } from '../../src/applicationset/controller/reconciler.ts';
import { settingsDatabase } from '../../src/applicationset/database.ts';
import { generateApplications } from '../../src/applicationset/generate.ts';
import {
  type GeneratorContext,
  type GeneratorServices,
  requeueAfterMs,
  runGenerator,
} from '../../src/applicationset/generators/index.ts';
import { objectReader, RESOURCES } from '../../src/applicationset/kubernetes.ts';
import { printParam } from '../../src/applicationset/params.ts';
import type { RepoFiles } from '../../src/applicationset/ports.ts';
import { decode, encode } from '../../src/applicationset/schema.ts';
import { validateApplications } from '../../src/applicationset/validate.ts';
import { WebhookHandler, WebhookServer } from '../../src/applicationset/webhook.ts';
import { errorMessage } from '../../src/errors.ts';
import { TokenSource } from '../../src/git/tokens.ts';
import { toGoValue, typeOf } from '../../src/gotemplate/values.ts';
import { getArray, getObject, getString, isObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { type KubernetesObject, nameOf, namespaceOf } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import { MetricsRegistry } from '../../src/metrics/registry.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import type { ObjectEvent, ObjectSource, SettingsKind } from '../../src/settings/object-source.ts';
import { formatTimestamp } from '../../src/settings/time.ts';
import { FakeKubernetes } from './fake-kubernetes.ts';
import { MockServer, type Route } from './mock-server.ts';

export interface RepoAnswer {
  /** Files by glob, then by path. */
  files?: Record<string, Record<string, string>>;
  directories?: string[];
  error?: string;
}

export interface WorldOptions {
  policy?: string;
  enablePolicyOverride?: boolean;
  progressiveSyncs?: boolean;
  refreshGraceSeconds?: number;
  namespaces?: string[];
  preservedAnnotations?: string[];
  preservedLabels?: string[];
  maxResourcesStatus?: number;
  dryRun?: boolean;
  allowedScmProviders?: string[];
  disableScmProviders?: boolean;
  tokenRefStrict?: boolean;
  submodules?: boolean;
  newGitFileGlobbing?: boolean;
}

export type Step =
  | { op: 'params' | 'generate' | 'reconcile'; name: string }
  | { op: 'apply'; object: KubernetesObject }
  /** `object` is a merge patch. */
  | { op: 'patch'; kind: 'Application' | 'ApplicationSet'; name: string; object: object }
  | { op: 'delete'; kind: 'Application' | 'ApplicationSet'; name: string }
  | { op: 'age'; name: string; seconds: number }
  | WebhookStep;

interface WebhookStep {
  op: 'webhook';
  method?: string;
  headers: Record<string, string>;
  body: string;
}

export interface WorldInput {
  objects: KubernetesObject[];
  /** Kinds of lists by `group/version/resource`, for the original only. */
  listKinds?: Record<string, string>;
  /** Answers of the repo server by `url@revision`. */
  repos?: Record<string, RepoAnswer>;
  routes?: Route[];
  env?: Record<string, string>;
  options?: WorldOptions;
  steps: Step[];
}

export interface StepAnswer {
  /** When the original has answered. */
  now?: string;
  error?: string;
  requeueAfter?: number;
  reason?: string;
  applications?: unknown[];
  objects?: unknown[];
  events?: string[];
  requests?: string[];
  repoRequests?: string[];
  status?: number;
  body?: string;
  validation?: Record<string, string>;
  /** The parameters as Go prints them, and the Go type of each. */
  params?: { text: string; types: Record<string, string> }[];
}

const NAMESPACE = 'argocd';

/** The settings that Argo CD cannot do without. */
export const SETTINGS: KubernetesObject[] = [
  {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'argocd-cm', namespace: NAMESPACE, labels: { 'app.kubernetes.io/part-of': 'argocd' } },
  },
  {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: 'argocd-secret',
      namespace: NAMESPACE,
      labels: { 'app.kubernetes.io/part-of': 'argocd' },
    },
    data: { 'server.secretkey': Buffer.from('x').toString('base64') },
  },
];

const resourceType = (kind: SettingsKind) => ({
  group: '',
  version: 'v1',
  name: kind === 'Secret' ? 'secrets' : 'configmaps',
});

/** The settings read from the same cluster. */
export function settingsSource(kube: FakeKubernetes): ObjectSource {
  const refuse = (): never => {
    throw new Error('not used');
  };
  return {
    namespace: NAMESPACE,
    get: (kind, name) => kube.get(resourceType(kind), name, { namespace: NAMESPACE }),
    create: refuse,
    update: refuse,
    delete: refuse,
    async *watch(kind, { labelSelector = '' }, signal): AsyncGenerator<ObjectEvent> {
      const options = { namespace: NAMESPACE, labelSelector };
      const { items, resourceVersion } = await kube.list(resourceType(kind), options);
      yield { type: 'SYNC', objects: items };
      for await (const event of kube.watchForever(resourceType(kind), {
        ...options,
        resourceVersion,
        signal,
      }))
        if (event.type !== 'BOOKMARK') yield { type: event.type, object: event.object };
    },
  };
}

export class World {
  readonly input: WorldInput;
  readonly kube = new FakeKubernetes(SETTINGS);
  readonly #server: MockServer | undefined;
  #repoRequests: string[] = [];
  #settings: SettingsManager | undefined;
  readonly #stop = new AbortController();
  #objects: { objects: ControllerObjects; following: Promise<void> } | undefined;

  private constructor(input: WorldInput, server: MockServer | undefined) {
    this.input = input;
    this.#server = server;
    for (const object of input.objects) this.kube.put(this.#inside(object));
  }

  static async start(input: WorldInput): Promise<World> {
    const server = input.routes ? await MockServer.start(input.routes) : undefined;
    return new World(input, server);
  }

  /** Replaces `{{server}}` and times such as `@now-60`. */
  #inside<T>(value: T): T {
    const text = stringifyJson(value).replace(/@now([+-]\d+)?/g, (_, seconds = '0') =>
      formatTimestamp(new Date(Date.now() + Number(seconds) * 1000)),
    );
    return parseJson(this.#server?.show(text, false) ?? text) as T;
  }

  #outside<T>(value: T): T {
    return this.#server ? (parseJson(this.#server.show(stringifyJson(value), true)) as T) : value;
  }

  #repositories(): RepoFiles {
    const answer = (
      kind: string,
      { repo, revision = '', ...rest }: { repo: Repository; revision?: string },
    ) => {
      const request = { ...rest, repo: repo.repo, revision };
      this.#repoRequests.push(`${kind} ${stringifyJson(request)}`);
      const found = this.input.repos?.[`${repo.repo}@${revision}`];
      if (!found) throw new Error(`no such repository or revision: ${repo.repo}@${revision}`);
      if (found.error) throw new Error(found.error);
      return found;
    };
    const files = ({ files = {} }: RepoAnswer, pattern = '') =>
      Object.fromEntries(
        Object.entries(files[pattern] ?? {}).map(([path, text]) => [path, Buffer.from(text)]),
      );
    return {
      getGitFiles: async (request) => ({ map: files(answer('gitFiles', request), request.path) }),
      getGitDirectories: async (request) => ({ paths: answer('gitDirectories', request).directories ?? [] }),
      getOciFiles: async (request) => ({ files: files(answer('ociFiles', request), request.glob) }),
      getOciDirectories: async (request) => ({ paths: answer('ociDirectories', request).directories ?? [] }),
    };
  }

  readonly #tokens = new TokenSource({ env: {}, logger: silentLogger });

  /** Settings and services as they are now. */
  async services(): Promise<GeneratorServices> {
    const { options = {}, env = {} } = this.input;
    await this.#settings?.close();
    const settings = await SettingsManager.open(settingsSource(this.kube));
    this.#settings = settings;
    return {
      kube: this.kube,
      // The fake client of the original has the messages of the API server.
      reader: objectReader(this.kube, false),
      database: settingsDatabase(settings, silentLogger),
      repositories: this.#repositories(),
      scm: {
        isEnabled: !options.disableScmProviders,
        allowedProviders: this.#inside(options.allowedScmProviders ?? []),
        rootCaPath: '',
        isStrict: options.tokenRefStrict === true,
        proxy: { proxy: '', noProxy: '' },
        tokens: this.#tokens,
        env: this.#inside(env),
      },
      namespace: NAMESPACE,
      submoduleEnabled: options.submodules === true,
      newGitFileGlobbing: options.newGitFileGlobbing === true,
      logger: silentLogger,
    };
  }

  async #context(name: string): Promise<GeneratorContext> {
    const [namespace = '', short = ''] = name.split('/');
    const type = { group: 'argoproj.io', version: 'v1alpha1', name: 'applicationsets' };
    const appSet = decode(await this.kube.get(type, short, { namespace }), 'ApplicationSet');
    return { ...(await this.services()), appSet, signal: undefined };
  }

  async #params(name: string): Promise<StepAnswer> {
    const context = await this.#context(name);
    const answer: StepAnswer = { params: [] };
    const { generators, template } = context.appSet.spec;
    for (const generator of generators ?? []) {
      try {
        for (const { params } of await runGenerator(generator, template, {}, context))
          for (const set of params) {
            const types = Object.entries(set).map(([key, value]) => [key, typeOf(toGoValue(value))]);
            answer.params?.push({ text: printParam(set), types: Object.fromEntries(types) });
          }
      } catch (error) {
        answer.error = errorMessage(error);
      }
    }
    return answer;
  }

  async #generate(name: string): Promise<StepAnswer> {
    const context = await this.#context(name);
    const { appSet } = context;
    const { applications, failure } = await generateApplications(context);
    const answer: StepAnswer = {
      ...(failure && { error: failure.error.message, reason: failure.reason }),
      requeueAfter: requeueAfterMs(appSet.spec.generators ?? [], 180_000) / 1000,
      applications: applications.map((application) => encode(application, 'Application')),
    };
    const problems = await validateApplications(applications, appSet, context);
    if (problems.size > 0) answer.validation = Object.fromEntries(problems);
    return answer;
  }

  /** What the controller reads from memory. It is up to date when this returns. */
  async #controllerObjects(): Promise<ControllerObjects> {
    if (!this.#objects) {
      const objects = new ControllerObjects({
        kube: this.kube,
        namespace: NAMESPACE,
        watchedNamespace: '',
        dryRun: this.input.options?.dryRun === true,
        logger: silentLogger,
      });
      await new Promise<void>((resolve) => {
        this.#objects = { objects, following: objects.follow(this.#stop.signal, resolve) };
      });
      return objects;
    }
    await setImmediate();
    return this.#objects.objects;
  }

  async #reconcile(name: string): Promise<StepAnswer> {
    const { options = {} } = this.input;
    const events: string[] = [];
    const objects = await this.#controllerObjects();
    const reconciler = new Reconciler({
      objects,
      services: await this.services(),
      events: { record: (_, reason, message) => events.push(`Normal ${reason} ${message}`) },
      metrics: new ControllerMetrics(new MetricsRegistry(), () => [], []),
      settings: {
        policy: {
          policy: (options.policy ?? 'sync') as ApplicationsSyncPolicy,
          isOverridable: options.enablePolicyOverride === true,
        },
        progressiveSyncs: options.progressiveSyncs === true,
        refreshGracePeriodMs: (options.refreshGraceSeconds ?? 0) * 1000,
        preservedAnnotations: options.preservedAnnotations ?? [],
        preservedLabels: options.preservedLabels ?? [],
        maxResourcesStatusCount: options.maxResourcesStatus ?? 0,
        concurrentApplicationUpdates: 1,
        requeueAfterMs: 180_000,
      },
      logger: silentLogger,
    });
    const answer: StepAnswer = {};
    try {
      answer.requeueAfter = (await reconciler.reconcile(name, this.#stop.signal)) / 1000;
    } catch (error) {
      answer.error = errorMessage(error);
    }
    return { ...answer, events, objects: this.#dump() };
  }

  /** All ApplicationSets and Applications as Go writes them. */
  #dump(): unknown[] {
    return [
      ...this.kube
        .all('applicationsets')
        .map((object) => encode(decode(object, 'ApplicationSet'), 'ApplicationSet')),
      ...this.kube.all('applications').map((object) => encode(decode(object, 'Application'), 'Application')),
    ];
  }

  /** Makes everything in the status of an ApplicationSet older. */
  #age(name: string, seconds: number): void {
    const object = this.kube
      .all('applicationsets')
      .find((item) => `${namespaceOf(item)}/${nameOf(item)}` === name);
    if (!object) throw new Error(`no ${name}`);
    const older = (entry: unknown): unknown => {
      if (!isObject(entry)) return entry;
      const time = getString(entry, 'lastTransitionTime');
      if (time === '') return entry;
      return { ...entry, lastTransitionTime: formatTimestamp(new Date(Date.parse(time) - seconds * 1000)) };
    };
    const status = getObject(object, 'status');
    for (const field of ['conditions', 'applicationStatus'])
      if (status?.[field]) status[field] = getArray(status, field).map(older);
    this.kube.put(object);
  }

  async #change(step: Extract<Step, { op: 'patch' | 'delete' }>): Promise<StepAnswer> {
    const [namespace = '', name = ''] = step.name.split('/');
    const type = RESOURCES[step.kind];
    if (step.op === 'delete') await this.kube.delete(type, name, { namespace });
    else await this.kube.patch(type, name, 'merge', this.#inside(step.object), { namespace });
    return {};
  }

  async #do(step: Step): Promise<StepAnswer> {
    switch (step.op) {
      case 'generate':
        return this.#generate(step.name);
      case 'params':
        return this.#params(step.name);
      case 'reconcile':
        return this.#reconcile(step.name);
      case 'patch':
      case 'delete':
        return this.#change(step);
      case 'apply':
        this.kube.put(this.#inside(step.object));
        return {};
      case 'age':
        this.#age(step.name, step.seconds);
        return {};
      case 'webhook':
        return this.#webhook(this.#inside(step));
    }
  }

  async #webhook({ method = 'POST', headers, body }: WebhookStep): Promise<StepAnswer> {
    const services = await this.services();
    const settings = this.#settings;
    assert.ok(settings);
    const objects = await this.#controllerObjects();
    const controller = {
      services,
      appSets: () => objects.applicationSets.values(),
      requestRefresh: (appSet: ApplicationSet, signal: AbortSignal) => objects.requestRefresh(appSet, signal),
    };
    const handler = new WebhookHandler({ controller, settings });
    const server = await WebhookServer.start({ handler, port: 0, host: '127.0.0.1' });
    try {
      const answer = await send({ port: server.port, method, headers }, body);
      await handler.close();
      return { ...answer, objects: this.#dump() };
    } finally {
      await server.close();
    }
  }

  async run(step: Step): Promise<StepAnswer> {
    let answer: StepAnswer;
    try {
      answer = await this.#do(step);
    } catch (error) {
      answer = { error: errorMessage(error) };
    }
    answer = this.#outside(answer);
    if (this.#server) {
      answer.requests = this.#server.requests;
      this.#server.requests = [];
    }
    answer.repoRequests = this.#repoRequests;
    this.#repoRequests = [];
    return canonical(answer);
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await this.#objects?.following;
    await this.#settings?.close();
    await this.#server?.close();
  }
}

/** Sends a webhook event. */
async function send(
  { port, method, headers }: { port: number; method: string; headers: Record<string, string> },
  body: string,
): Promise<{ status: number; body: string }> {
  // Node.js writes headers as Latin-1, unless it sends them together with a text.
  const bytes = Object.entries(headers).map(([name, value]) => [name, Buffer.from(value).toString('latin1')]);
  const sent = request({
    host: '127.0.0.1',
    port,
    method,
    path: '/api/webhook',
    headers: { ...Object.fromEntries(bytes), 'Content-Length': Buffer.byteLength(body) },
    agent: false,
  });
  sent.end(Buffer.from(body));
  const [response] = (await once(sent, 'response')) as [IncomingMessage];
  return { status: response.statusCode ?? 0, body: await text(response) };
}

/** Runs all steps. */
export async function runWorld(input: WorldInput): Promise<StepAnswer[]> {
  const world = await World.start(input);
  try {
    const answers: StepAnswer[] = [];
    for (const step of input.steps) answers.push(await world.run(step));
    return answers;
  } finally {
    await world.close();
  }
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

/** Metadata that differs from run to run. */
const VOLATILE = new Set(['resourceVersion', 'uid', 'creationTimestamp', 'managedFields']);

/** Without versions and identifiers, and with ages in place of times near the present. */
export function canonical({ now: answeredAt, ...answer }: StepAnswer): StepAnswer {
  const now = answeredAt === undefined ? Date.now() : Date.parse(answeredAt);
  const clean = (item: unknown): unknown => {
    if (typeof item === 'string' && TIME.test(item)) {
      const age = Math.round((now - Date.parse(item)) / 10_000) * 10;
      return Math.abs(age) < 86_400 ? `${age} s ago` : item;
    }
    if (Array.isArray(item)) return item.map(clean);
    if (!isObject(item)) return item;
    const entries = Object.entries(item).filter(([name]) => !VOLATILE.has(name));
    return Object.fromEntries(entries.map(([name, entry]) => [name, clean(entry)]));
  };
  // What is left of a grace period.
  const { requeueAfter = 0, requests } = answer;
  if (requeueAfter % 1 !== 0) answer.requeueAfter = Math.round(requeueAfter / 10) * 10;
  // The client of the original for GitHub Apps sends a body that says nothing.
  if (requests) answer.requests = requests.map((request) => request.replace(/ null\n$/, ''));
  const present = Object.entries(answer).filter(
    ([, value]) =>
      value !== undefined && value !== 0 && value !== '' && !(Array.isArray(value) && value.length === 0),
  );
  return clean(Object.fromEntries(present)) as StepAnswer;
}
