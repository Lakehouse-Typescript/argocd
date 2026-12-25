/** Compares scenarios with the original, and helps to write them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { getArray, getObject, isObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers } from '../support/conformance.ts';
import { canonical, runWorld, type Step, type StepAnswer, type WorldInput } from './world.ts';

const ORACLE = '/opt/oracle/bin/oracle-applicationset';

/** The answers of the original to calls of any operation. */
export const askOriginal = (name: string, calls: { op: string; p: unknown }[]) =>
  originalAnswers(`applicationset/${name}`, calls, ORACLE);

/**
 * Runs all scenarios, by name, here and in the original, and expects the same answers.
 *
 * @param options With `mayAskLess` we may leave out requests of the original, but not send others.
 */
export function compareScenarios(
  fixture: string,
  scenarios: Record<string, WorldInput>,
  { mayAskLess = false }: { mayAskLess?: boolean } = {},
): void {
  const names = Object.keys(scenarios);
  let answers: ReturnType<typeof askOriginal> | undefined;
  const original = (index: number) => {
    answers ??= askOriginal(
      fixture,
      Object.values(scenarios).map((p) => ({ op: 'world', p })),
    );
    return answers[index];
  };
  for (const [index, name] of names.entries())
    test(name, async (context) => {
      const input = scenarios[name];
      const answer = original(index);
      assert.ok(input && answer);
      if (answer.error?.startsWith('panic: ')) return context.skip('the original panics');
      assert.equal(answer.error, undefined);
      const show = isUnordered(input) ? (step: StepAnswer) => sorted(comparable(step)) : comparable;
      const expected = (answer.result as StepAnswer[]).map((step) => show(canonical(step)));
      // Status timestamps keep whole seconds. Fix the fractional part so grace periods
      // consistently go through the same rounding as the recorded durations.
      if (input.options?.refreshGraceSeconds) {
        context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 0, 0, 0, 500) });
      }
      const actual = (await runWorld(input)).map(show);
      if (mayAskLess) for (const [step, wanted] of expected.entries()) checkRequests(actual[step], wanted);
      for (const [step, wanted] of expected.entries())
        assert.deepEqual(actual[step], wanted, `step ${step + 1}: ${JSON.stringify(input.steps[step])}`);
    });
}

/** Expects that all our requests are also in the original, and takes them out. */
function checkRequests(actual: StepAnswer | undefined, expected: StepAnswer): void {
  // Neither an empty query nor the order in a query means anything.
  const plain = (request: string): string =>
    request.replace(/\?(\S*)/, (_, query: string) => query && `?${query.split('&').sort().join('&')}`);
  const known = new Set(expected.requests?.map(plain));
  const others = (actual?.requests ?? []).filter((request) => !known.has(plain(request)));
  assert.deepEqual(others, [], `the original only sends ${[...known].join('\n')}`);
  delete actual?.requests;
  delete expected.requests;
}

/** True for generators whose parameters have a random order in the original. */
const isUnordered = ({ objects }: WorldInput): boolean => /"(clusters|merge)":/.test(JSON.stringify(objects));

function sorted({ params, applications, error, repoRequests, ...rest }: StepAnswer): StepAnswer {
  const byText = <T>(items: T[]): T[] => items.sort((a, b) => (stringifyJson(a) < stringifyJson(b) ? -1 : 1));
  return {
    ...rest,
    ...(params && { params: byText(params) }),
    ...(applications && { applications: byText(applications) }),
    // The original stops at the first problem that it comes across.
    ...(error === undefined ? repoRequests && { repoRequests } : { error }),
  };
}

/** Requests to the repo server look different here. */
function comparable(answer: StepAnswer): StepAnswer {
  const { repoRequests, error, objects, events, params, ...rest } = answer;
  return {
    ...rest,
    ...(params && { params: params.map(withoutPointer) }),
    ...(objects && { objects: objects.map(comparableObject) }),
    // The original deletes Applications in random order.
    ...(events && { events: events.toSorted() }),
    // The original looks at the keys in random order.
    ...(error && { error: shortened(error) }),
    ...(repoRequests && { repoRequests: repoRequests.map(comparableRequest) }),
  };
}

/** The original has a pointer to the id of a GitHub repository, so that it prints a random address. */
const withoutPointer = ({ text, types }: NonNullable<StepAnswer['params']>[number]) => ({
  text: text.replace(/(?<=repository_id:)(?:0x[0-9a-f]+|[0-9]+)/, '?'),
  types: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, type.replace(/^\*/, '')])),
});

/** Without the parts of an error that show whole objects or the time. */
const shortened = (error: string): string =>
  error
    .replace(/(found duplicate key|Duplicate key was|Object 'Kind' is missing) .*/s, '$1')
    .replace(/(?<=\[rate reset in )[0-9hms]+/, '?');

/** The original writes some empty lists as `null`. */
const withoutNull = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(':null', ':[]')) as T;

/** The fake client of the original does not always say what an object is. */
function comparableObject(object: unknown): unknown {
  assert.ok(isObject(object));
  const { apiVersion: _, ...rest } = withoutNull(object);
  for (const condition of getArray(rest, 'status', 'conditions'))
    if (isObject(condition)) condition['message'] = shortened(String(condition['message']));
  const health = getObject(rest, 'status', 'health');
  if (health?.['message']) health['message'] = shortened(String(health['message']));
  const resources = getArray(rest, 'status', 'resources').map((item) => {
    assert.ok(isObject(item));
    const { group: _group, version: _version, kind: _kind, ...resource } = item;
    return resource;
  });
  return resources.length === 0 ? rest : { ...rest, status: { ...getObject(rest, 'status'), resources } };
}

const REQUEST_FIELDS = ['path', 'glob', 'revision', 'submoduleEnabled', 'NewGitFileGlobbingEnabled'];

function comparableRequest(text: string): string {
  const space = text.indexOf(' ');
  const request = parseJson(text.slice(space + 1));
  assert.ok(isObject(request));
  const { repo, noRevisionCache, verifyCommit, sourceIntegrity } = request;
  const url = isObject(repo) ? repo['repo'] : repo;
  const fields = [url, ...REQUEST_FIELDS.map((name) => request[name] || ''), noRevisionCache === true];
  return `${text.slice(0, space)} ${fields.join(' ')} ${verifyCommit === true} ${inspect(sourceIntegrity, { sorted: true, depth: 9 })}`;
}

/** An ApplicationSet with the name `guestbook`. */
export const appSet = (spec: object, metadata: object = {}): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'ApplicationSet',
  metadata: { name: 'guestbook', namespace: 'argocd', uid: 'guestbook-uid', ...metadata },
  spec: { template: template('x'), ...spec },
});

/** A template with a name and a few other fields. */
export const template = (name: string, spec: object = {}, metadata: object = {}): object => ({
  metadata: { name, ...metadata },
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
    destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
    ...spec,
  },
});

export const project = (name: string, spec: object = {}): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'AppProject',
  metadata: { name, namespace: 'argocd' },
  spec: { destinations: [{ server: '*', namespace: '*' }], sourceRepos: ['*'], ...spec },
});

export const secret = (
  name: string,
  stringData: Record<string, string>,
  metadata: object = {},
): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name, namespace: 'argocd', ...metadata },
  stringData,
});

export const configMap = (name: string, data: Record<string, string>): KubernetesObject => ({
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name, namespace: 'argocd' },
  data,
});

/** The secret of a cluster. */
export const cluster = (
  name: string,
  server: string,
  {
    labels = {},
    annotations = {},
    ...data
  }: { labels?: object; annotations?: object; project?: string } = {},
): KubernetesObject =>
  secret(
    `cluster-${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
    { name, server, config: '{}', ...data },
    {
      labels: { 'argocd.argoproj.io/secret-type': 'cluster', ...labels },
      ...(Object.keys(annotations).length > 0 && { annotations }),
    },
  );

/** An Application of the ApplicationSet `guestbook` that is in the cluster already. */
export const live = (
  name: string,
  { metadata, spec, ...rest }: { metadata?: object; spec?: object; status?: object; operation?: object } = {},
): KubernetesObject => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Application',
  metadata: {
    name,
    namespace: 'argocd',
    ownerReferences: [
      {
        apiVersion: 'argoproj.io/v1alpha1',
        kind: 'ApplicationSet',
        name: 'guestbook',
        uid: 'guestbook-uid',
        controller: true,
        blockOwnerDeletion: true,
      },
    ],
    ...metadata,
  },
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'HEAD' },
    destination: { server: 'https://kubernetes.default.svc', namespace: 'guestbook' },
    ...spec,
  },
  ...rest,
});

export const DEFAULTS = [project('default')];

/** The parameters and the Applications of an ApplicationSet that is called `guestbook`. */
export function generate(set: KubernetesObject, world: Omit<Partial<WorldInput>, 'steps'> = {}): WorldInput {
  return {
    ...world,
    objects: [...DEFAULTS, ...(world.objects ?? []), set],
    steps: [
      { op: 'params', name: 'argocd/guestbook' },
      { op: 'generate', name: 'argocd/guestbook' },
    ],
  };
}

/** Several looks at an ApplicationSet that is called `guestbook`, with changes in between. */
export const reconcile = (
  objects: readonly KubernetesObject[],
  steps: readonly (Step | 'reconcile')[],
  world: Omit<Partial<WorldInput>, 'steps' | 'objects'> = {},
): WorldInput => ({
  ...world,
  objects: [...DEFAULTS, ...objects],
  steps: steps.map((step) => (step === 'reconcile' ? { op: 'reconcile', name: 'argocd/guestbook' } : step)),
});
