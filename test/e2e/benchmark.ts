/**
 * Measures how long an application controller and a repo server take for many applications, and what they use.
 * It needs the test cluster for itself, and runs on Linux only.
 *
 * Usage: KUBECONFIG_TEST=<kubeconfig> node test/e2e/benchmark.ts original|ours [number of applications]
 */
import { readFileSync } from 'node:fs';
import { sleep } from '../../src/async.ts';
import { stringifyYamlDocuments } from '../../src/yaml/index.ts';
import { startPrograms } from './support/programs.ts';
import { CLUSTER, commit, createRepository, NAMESPACE, TYPES, World } from './support/world.ts';

const [kind = 'ours', count = '200'] = process.argv.slice(2);
if (kind !== 'original' && kind !== 'ours')
  throw new Error('the first argument must be "original" or "ours"');
const names = Array.from({ length: Number(count) }, (_, index) => `app-${index}`);
const TARGET = 'e2e-benchmark';
const inNamespace = { namespace: NAMESPACE };

/** Two config maps, a service, a service account and a deployment without pods. */
function manifests(name: string, version: string): string {
  const selector = { app: name };
  const object = (apiVersion: string, kind: string, suffix: string, more: object): object => ({
    apiVersion,
    kind,
    metadata: { name: `${name}-${suffix}`, labels: { version } },
    ...more,
  });
  const containers = [{ name: 'main', image: 'nginx:1.27', resources: { requests: { cpu: '100m' } } }];
  return stringifyYamlDocuments([
    object('v1', 'ConfigMap', 'one', { data: { version } }),
    object('v1', 'ConfigMap', 'two', { data: { version } }),
    object('v1', 'Service', 'service', { spec: { selector, ports: [{ port: 80 }] } }),
    object('v1', 'ServiceAccount', 'account', {}),
    object('apps/v1', 'Deployment', 'main', {
      spec: {
        replicas: 0,
        selector: { matchLabels: selector },
        template: { metadata: { labels: selector }, spec: { containers } },
      },
    }),
  ]);
}

const commitVersion = (version: string): void =>
  commit(
    'benchmark',
    Object.fromEntries(names.map((name) => [`${name}/all.yaml`, manifests(name, version)])),
  );

interface Usage {
  /** Seconds. */
  cpu: number;
  /** MiB. */
  memory: number;
}

function usageOf(id: number): Usage {
  const [, fields = ''] = readFileSync(`/proc/${id}/stat`, 'utf8').split(') ');
  const ticks = fields.split(' ').slice(11, 13).map(Number);
  const [, kibibytes = '0'] = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${id}/status`, 'utf8')) ?? [];
  return { cpu: ticks.reduce((sum, each) => sum + each, 0) / 100, memory: Number(kibibytes) / 1024 };
}

const world = new World();
const { client } = world;
await world.uninstall();
const url = createRepository('benchmark');
commitVersion('one');
await world.install({});
await client.create(TYPES.namespaces, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: TARGET } });
for (const name of names)
  await client.create(
    TYPES.applications,
    {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Application',
      metadata: { name },
      spec: {
        project: 'default',
        source: { repoURL: url, path: name, targetRevision: 'main' },
        destination: { name: CLUSTER, namespace: TARGET },
        syncPolicy: { automated: {} },
      },
    },
    inNamespace,
  );

const programs = await startPrograms({ repoServer: kind, controller: kind }, 'warn');
const usages = (): Usage[] => [usageOf(programs.ids.controller), usageOf(programs.ids.repoServer)];
const results: Record<string, Record<string, string>> = {};

/** Does something, waits for its end, and adds what it took to the results. */
async function measure(what: string, action: () => Promise<void>): Promise<void> {
  const before = usages();
  const started = performance.now();
  await action();
  const seconds = (performance.now() - started) / 1000;
  const after = usages();
  const used = after.map(({ cpu }, index) => (cpu - (before[index]?.cpu ?? 0)).toFixed(1));
  results[what] = {
    seconds: seconds.toFixed(1),
    'CPU seconds': used.join(' + '),
    'memory (MiB)': after.map(({ memory }) => memory.toFixed(0)).join(' + '),
  };
  await sleep(5000);
}

const refresh = async (how: 'normal' | 'hard'): Promise<void> => {
  const metadata = { annotations: { 'argocd.argoproj.io/refresh': how } };
  await Promise.all(
    names.map((name) => client.patch(TYPES.applications, name, 'merge', { metadata }, inNamespace)),
  );
};

/** Waits until every application has deployed the same commit, other than `last`, and returns it. */
async function untilSynced(last = ''): Promise<string> {
  for (;;) {
    const { items } = await client.list(TYPES.applications, inNamespace);
    const states = items.map(({ metadata, status }) => {
      const { sync, health, operationState } = Object(status);
      const isDone =
        sync?.status === 'Synced' &&
        health?.status === 'Healthy' &&
        operationState?.phase === 'Succeeded' &&
        metadata?.annotations?.['argocd.argoproj.io/refresh'] === undefined;
      return isDone ? String(sync.revision) : '';
    });
    const [revision = ''] = states;
    if (revision !== '' && revision !== last && states.every((state) => state === revision)) return revision;
    await sleep(1000);
  }
}

try {
  let revision = '';
  await measure('deploy everything', async () => {
    revision = await untilSynced();
  });
  commitVersion('two');
  await measure('change everything', async () => {
    await refresh('normal');
    await untilSynced(revision);
  });
  await measure('30 seconds of rest', () => sleep(30_000));
  await measure('hard refresh', async () => {
    await refresh('hard');
    await untilSynced();
  });
} finally {
  console.log(`${kind}: ${names.length} applications; controller + repo server`);
  console.table(results);
  await programs.close();
  for (const name of names) await client.delete(TYPES.applications, name, inNamespace).catch(() => undefined);
  await world.uninstall();
  client.close();
}
