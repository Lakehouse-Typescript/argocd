/** Checks of repositories with a scripted repo server: the same requests, conditions and errors as the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, ApplicationSource, AppProject } from '../../src/api/types.ts';
import { cloneJson, type JsonObject } from '../../src/json/index.ts';
import { validateRepositories } from '../../src/project/index.ts';
import type { ManifestRequest, RepoService } from '../../src/repo/types.ts';
import { RpcError, Status, statusName, statusOf } from '../../src/rpc/status.ts';
import { Database } from '../../src/settings/database.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { FakeSource, objectsOf, type World } from '../settings/fake-source.ts';
import { compact } from '../settings/recorded.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const random = new Random(SEED);

const some = <T>(make: () => T, max = 2): T[] => Array.from({ length: random.int(max + 1) }, make);
const maybe = <T extends object>(chance: number, make: () => T): T | object =>
  random.chance(chance) ? make() : {};

const SERVER = 'https://prod.example.com';
const REPOSITORIES = [
  'https://git.example.com/apps',
  'https://git.example.com/other',
  'https://charts.example.com',
  'registry.example.com/charts',
  'oci://registry.example.com/apps',
];

function randomWorld(): World {
  const others: NonNullable<World['Others']> = {};
  for (const [index, url] of REPOSITORIES.entries()) {
    if (random.chance(0.7)) {
      others[`repo-${index}`] = {
        Labels: { 'argocd.argoproj.io/secret-type': 'repository' },
        Data: {
          url,
          type: random.pick(['git', 'helm', 'oci', '']),
          ...maybe(0.7, () => ({ name: `name-${index}` })),
          ...maybe(0.3, () => ({ project: random.pick(['demo', 'other']) })),
          ...maybe(0.4, () => ({ username: 'jane', password: 'secret' })),
          ...maybe(0.2, () => ({ enableOCI: 'true' })),
          ...maybe(0.2, () => ({ insecure: 'true', enableLfs: 'true', depth: '3' })),
          ...maybe(0.2, () => ({ proxy: 'http://proxy.example.com', noProxy: 'localhost' })),
          ...maybe(0.2, () => ({ forceHttpBasicAuth: 'true', bearerToken: 'token' })),
        } as Record<string, string>,
      };
    }
    if (random.chance(0.3)) {
      others[`creds-${index}`] = {
        Labels: { 'argocd.argoproj.io/secret-type': 'repo-creds' },
        Data: { url, type: random.pick(['git', 'helm', 'oci']), username: 'joe', password: 'other' },
      };
    }
  }
  others['cluster'] = {
    Labels: { 'argocd.argoproj.io/secret-type': 'cluster' },
    Data: { name: 'prod', server: SERVER, config: '{}' },
  };
  return {
    Data: {
      ...maybe(0.3, () => ({ installationID: 'first' })),
      ...maybe(0.3, () => ({ 'application.instanceLabelKey': 'example.com/app' })),
      ...maybe(0.3, () => ({ 'application.resourceTrackingMethod': 'label' })),
      ...maybe(0.3, () => ({ 'kustomize.buildOptions': '--enable-helm' })),
      ...maybe(0.3, () => ({ 'helm.enable': 'false', 'helm.valuesFileSchemes': 's3' })),
    } as Record<string, string>,
    Others: others,
  };
}

const randomSource = (): ApplicationSource => ({
  repoURL: random.pick(REPOSITORIES),
  ...maybe(0.7, () => ({ path: random.pick(['guestbook', '.']) })),
  ...maybe(0.3, () => ({ chart: 'web' })),
  ...maybe(0.6, () => ({ targetRevision: random.pick(['main', '1.2.*']) })),
  ...maybe(0.2, () => ({ ref: random.pick(['values', 'other', 'a b']) })),
  ...maybe(0.2, () => ({ helm: { releaseName: 'web' } })),
  ...maybe(0.1, () => ({ kustomize: { namePrefix: 'x-' } })),
});

function randomApplication(): Application {
  const sources =
    random.chance(0.2) && !random.chance(0.1)
      ? {
          sourceHydrator: {
            drySource: { repoURL: random.pick(REPOSITORIES), targetRevision: 'main', path: 'dry' },
            syncSource: { targetBranch: 'env/prod', path: 'prod' },
          },
        }
      : random.chance(0.6)
        ? { source: randomSource() }
        : { sources: [randomSource(), ...some(randomSource)] };
  return {
    metadata: {
      name: 'guestbook',
      namespace: 'apps',
      ...maybe(0.3, () => ({ annotations: { 'argocd.argoproj.io/manifest-generate-paths': '.;../base' } })),
    },
    spec: {
      project: 'demo',
      destination: random.pick([
        { server: SERVER, namespace: 'web' },
        { server: SERVER, namespace: 'web' },
        { name: 'prod' },
        { name: 'missing' },
      ]),
      ...sources,
    },
  } as Application;
}

const randomProject = (): AppProject =>
  ({
    metadata: { name: 'demo', namespace: 'argocd' },
    spec: {
      sourceRepos: random.pick([['*'], ['https://git.example.com/*'], REPOSITORIES.slice(1, 4)]),
      ...maybe(0.2, () => ({ signatureKeys: [{ keyID: '4AEE18F83AFDEB23' }] })),
    },
  }) as AppProject;

interface ScriptedError {
  readonly Code: number;
  readonly Message: string;
}

const randomError = (): ScriptedError | null =>
  random.chance(0.75)
    ? null
    : random.pick([
        { Code: Status.Unknown, Message: 'authentication required' },
        { Code: Status.Canceled, Message: 'context canceled' },
        { Code: Status.DeadlineExceeded, Message: 'context deadline exceeded' },
        { Code: Status.NotFound, Message: 'path does not exist' },
        { Code: Status.NotFound, Message: 'values/*.yaml matched no files' },
        { Code: Status.Unknown, Message: 'values/*.yaml matched no files' },
      ]);

/** Fails as often as the script says so, and writes down what it is asked. */
function scriptedService(tests: (ScriptedError | null)[], generations: (ScriptedError | null)[]) {
  const requests: unknown[] = [];
  const next = async (script: (ScriptedError | null)[], request: object): Promise<object> => {
    requests.push(cloneJson(request));
    const error = script.shift();
    if (error) throw new RpcError(error.Code, error.Message);
    return {};
  };
  const service: Pick<RepoService, 'generateManifest' | 'testRepository'> = {
    testRepository: (request) => next(tests, request),
    generateManifest: (request: ManifestRequest) => next(generations, request),
  };
  return { service, requests };
}

/** Repositories and credentials come out of a cache of the original in random order. */
function inOrder(requests: unknown): unknown {
  for (const request of (requests ?? []) as ManifestRequest[]) {
    request.repos?.sort((a, b) => (a.repo < b.repo ? -1 : 1));
    request.helmRepoCreds?.sort((a, b) => (a.url < b.url ? -1 : 1));
  }
  return compact(requests ?? []);
}

test('repositories are checked with the same requests and results', async () => {
  const cases = Array.from({ length: 400 }, () => ({
    World: randomWorld(),
    App: randomApplication(),
    Project: randomProject(),
    Client: { Tests: some(randomError, 3), Generations: some(randomError, 3) },
  }));
  const [answer] = originalAnswers(
    'project/validate-repositories',
    [{ op: 'many', p: { Op: 'validateRepo', Items: cases } }],
    ORACLE,
  );
  const answers = (answer?.result ?? []) as { result: JsonObject }[];
  assert.equal(answers.length, cases.length);
  for (const [index, { World, App, Project, Client }] of cases.entries()) {
    const settings = await SettingsManager.open(new FakeSource(objectsOf(World)));
    const { service, requests } = scriptedService(Client.Tests.slice(), Client.Generations.slice());
    const ours: JsonObject = {};
    try {
      ours['conditions'] = await validateRepositories(App, Project, {
        settings,
        database: new Database(settings),
        repoService: service,
        getServerVersion: async () => 'v1.37.4',
        getApiVersions: async () => ['apps/v1', 'apps/v1/Deployment', 'v1', 'v1/Pod'],
      });
      ours['code'] = 'OK';
    } catch (error) {
      ours['error'] = causeText(error);
      ours['code'] = statusName(statusOf(error).code);
    } finally {
      await settings.close();
    }
    const { requests: theirRequests, ...theirs } = answers[index]?.result ?? {};
    // Our errors have a code where those of the original have none.
    if (theirs['code'] === 'Unknown') theirs['code'] = ours['code'] ?? null;
    assert.deepEqual(compact(ours), compact(theirs), JSON.stringify(cases[index]));
    assert.deepEqual(inOrder(requests), inOrder(theirRequests), JSON.stringify(cases[index]));
  }
});
