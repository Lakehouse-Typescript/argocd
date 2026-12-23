/** The project of an application with what it inherits and what belongs to it, compared with the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Application, AppProject } from '../../src/api/types.ts';
import { cloneJson, compareStrings, isObject, type JsonObject } from '../../src/json/index.ts';
import {
  getAppProject,
  getAppProjectWithScopedResources,
  isDnsLabel,
  isDnsSubdomain,
} from '../../src/project/index.ts';
import { Database, projectContext } from '../../src/settings/database.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { FakeSource, objectsOf, type World } from '../settings/fake-source.ts';
import { compact, outcome } from '../settings/recorded.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const random = new Random(SEED);

const some = <T>(make: () => T, max = 2): T[] => Array.from({ length: random.int(max + 1) }, make);

const NAMES = ['web', 'api', 'base', 'strict'];
const kind = () => ({ group: random.pick(['*', 'apps', '']), kind: random.pick(['*', 'Secret']) });

function randomProject(name: string): AppProject {
  const labels = { team: random.pick(['a', 'b']), ...(random.chance(0.5) && { base: 'yes' }) };
  return {
    metadata: { name, namespace: 'argocd', ...(random.chance(0.8) && { labels }) },
    spec: {
      ...(random.chance(0.7) && { sourceRepos: some(() => `https://git.example.com/${random.int(3)}`) }),
      ...(random.chance(0.7) && {
        destinations: some(() => ({ server: 'https://prod.example.com', namespace: `ns-${random.int(3)}` })),
      }),
      ...(random.chance(0.4) && { sourceNamespaces: [random.pick(['apps', 'app*', 'other'])] }),
      ...(random.chance(0.4) && { clusterResourceWhitelist: some(kind) }),
      ...(random.chance(0.4) && { clusterResourceBlacklist: some(kind) }),
      ...(random.chance(0.4) && { namespaceResourceWhitelist: some(kind) }),
      ...(random.chance(0.4) && { namespaceResourceBlacklist: some(kind) }),
      ...(random.chance(0.4) && {
        syncWindows: some(() => ({ kind: 'allow', schedule: '* * * * *', duration: `${random.int(9)}h` })),
      }),
      ...(random.chance(0.4) && {
        destinationServiceAccounts: some(() => ({
          server: '*',
          namespace: '*',
          defaultServiceAccount: random.pick(['sa', 'deployer']),
        })),
      }),
    },
  } as AppProject;
}

function randomGlobalProjects(): string {
  const selectors = [
    '{matchLabels: {base: "yes"}}',
    '{matchLabels: {team: a}}',
    '{matchExpressions: [{key: base, operator: DoesNotExist}]}',
    '{matchExpressions: [{key: team, operator: In, values: [a, b]}]}',
    '{matchExpressions: [{key: team, operator: Like}]}',
    '{}',
  ];
  return some(
    () =>
      `- projectName: ${random.pick([...NAMES, 'missing'])}\n  labelSelector: ${random.pick(selectors)}\n`,
    3,
  ).join('');
}

function randomWorld(): World {
  const project = (): string => random.pick([...NAMES, '']);
  const others: NonNullable<World['Others']> = {};
  for (let index = random.int(4); index > 0; index--) {
    others[`repo-${index}`] = {
      Labels: { 'argocd.argoproj.io/secret-type': 'repository' },
      Data: { url: `https://git.example.com/own-${index}`, project: project() },
    };
  }
  for (let index = random.int(4); index > 0; index--) {
    others[`cluster-${index}`] = {
      Labels: { 'argocd.argoproj.io/secret-type': 'cluster' },
      Data: {
        name: `cluster-${index}`,
        server: `https://${index}.example.com`,
        config: '{}',
        project: project(),
        ...(random.chance(0.5) && { namespaces: random.pick(['a', 'a,b', ' b , c']) }),
      },
    };
  }
  const globalProjects = random.pick([randomGlobalProjects(), randomGlobalProjects(), '', '[']);
  return { Data: globalProjects === '' ? {} : { globalProjects }, Others: others };
}

const appOf = (project: string, namespace: string): Application =>
  ({ metadata: { name: 'guestbook', namespace }, spec: { project, destination: {} } }) as Application;

/** The value, or its error as the oracle shows it. */
function answerOf(read: () => unknown): unknown {
  const [value, error] = outcome(read);
  return error === '' ? value : { error };
}

/** The original takes repositories and clusters from a cache in random order. */
function inOrder(answers: JsonObject[]): unknown {
  for (const { project } of answers) {
    const spec = isObject(project) && isObject(project['spec']) ? project['spec'] : {};
    for (const field of ['sourceRepos', 'destinations']) {
      const entries = spec[field];
      if (Array.isArray(entries)) entries.sort((a, b) => compareStrings(sortKey(a), sortKey(b)));
    }
  }
  return compact(answers);
}

const sortKey = (entry: unknown): string =>
  isObject(entry) ? `${String(entry['server'])} ${String(entry['namespace'])}` : String(entry);

test('projects inherit from global projects and own repositories and clusters', async () => {
  const cases = Array.from({ length: 300 }, () => ({
    World: randomWorld(),
    Projects: NAMES.map(randomProject),
    Apps: [...NAMES, 'missing', ''].map((name) => appOf(name, random.pick(['argocd', 'argocd', 'apps']))),
  }));
  const answers = originalAnswers(
    'project/projects',
    [{ op: 'many', p: { Op: 'projects', Items: cases } }],
    ORACLE,
  );
  const theirs = answers[0]?.result as JsonObject[];
  for (const [index, { World, Projects, Apps }] of cases.entries()) {
    const source = new FakeSource(objectsOf(World));
    const settings = await SettingsManager.open(source);
    const database = new Database(settings);
    try {
      const projects = new Map(Projects.map((project) => [project.metadata.name, project]));
      const context = projectContext(settings, database, (name) => projects.get(name));
      const ours = Apps.map((app) => ({
        project: answerOf(() => cloneJson(getAppProject(app, context))),
        scoped: answerOf(() => {
          const scoped = getAppProjectWithScopedResources(app.spec.project || 'default', context);
          return {
            project: scoped.project,
            repositories: scoped.repositories.map(({ repo }) => repo).sort(compareStrings),
            clusters: scoped.clusters.map(({ server }) => server).sort(compareStrings),
          };
        }),
      }));
      assert.deepEqual(
        inOrder(ours),
        inOrder(theirs[index]?.['result'] as JsonObject[]),
        JSON.stringify(cases[index]),
      );
    } finally {
      await settings.close();
    }
  }
});

test('names of pods, namespaces and containers follow the rules of Kubernetes', () => {
  const letters = ['a', 'z', '0', '-', '.', 'A', '_', ' ', 'é', '\n'];
  const names = [
    'argocd-server-794644486d-r8v9d',
    'kubectl delete pods',
    'kubectl -n kube-system delete pods --all',
    'delete+*+from+etcd%3b',
    'argocd',
    ...['', 'a\n', 'a'.repeat(63), 'a'.repeat(64), `${'a.'.repeat(126)}a`, `${'a.'.repeat(126)}ab`, 'a..b'],
    ...Array.from({ length: 300 }, () =>
      some(() => random.pick(letters.slice(0, 1 + random.int(10))), 6).join(''),
    ),
  ];
  const [answer] = originalAnswers(
    'project/names',
    [{ op: 'many', p: { Op: 'names', Items: names } }],
    ORACLE,
  );
  const theirs = ((answer?.result ?? []) as JsonObject[]).map(({ result }) => result);
  assert.deepEqual(
    names.map((name) => [isDnsSubdomain(name), isDnsLabel(name), isDnsLabel(name)]),
    theirs,
  );
});
