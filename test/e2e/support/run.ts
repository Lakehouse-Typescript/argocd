/**
 * Plays scenarios and writes down what happens. Usage: node run.ts <implementation> <output> [scenario…]
 *
 * The implementation is `original`, `ours` (everything in this process), or the names for the repo server and for the
 * controller, such as `ours/ours` (separate programs) and `original/ours`.
 */
import { writeFileSync } from 'node:fs';
import { mapConcurrent } from '../../../src/async.ts';
import { stringifyJson } from '../../../src/json/index.ts';
import { type Kind, type Programs, startInProcess, startPrograms } from './programs.ts';
import { play, type Scenario, type Snapshot } from './scenario.ts';
import { SCENARIOS } from './scenarios.ts';
import { DEFINITIONS } from './special-scenarios.ts';
import { createRepository, World } from './world.ts';

const [implementation, output = '', ...names] = process.argv.slice(2);
function start(implementation: string): Promise<Programs> {
  if (implementation === 'ours') return startInProcess();
  const [repoServer = 'original', controller = repoServer] = implementation.split('/') as Kind[];
  return startPrograms({ repoServer, controller });
}

const PARALLEL = Number(process.env.PARALLEL ?? 8);

const world = new World();
createRepository('repository', process.env.TESTDATA ?? '/home/user/argoproj/argo-cd/test/e2e/testdata');
await world.uninstall();
await world.install({ 'timeout.reconciliation': '120s' });
const programs = await start(implementation ?? '');
try {
  const scenarios = SCENARIOS.filter(({ name }) => names.length === 0 || names.includes(name));
  const results: Record<string, Snapshot[] | string> = {};
  const groups = Map.groupBy(scenarios, ({ group, name }) => group ?? name);
  const playGroup = async (group: readonly Scenario[]): Promise<void> => {
    for (const scenario of group) {
      const started = Date.now();
      results[scenario.name] = await play(world, programs.appState, scenario).catch(
        (error: unknown) => `failed: ${error instanceof Error ? error.stack : error}`,
      );
      process.stderr.write(`${scenario.name} ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
    }
  };
  // New kinds change what the cluster offers, and with it the cached manifests of all applications.
  await playGroup(groups.get(DEFINITIONS) ?? []);
  groups.delete(DEFINITIONS);
  await mapConcurrent([...groups.values()], PARALLEL, playGroup);
  const metrics = await (await fetch(`http://127.0.0.1:${programs.metricsPort}/metrics`)).text();
  writeFileSync(output, stringifyJson({ results, metrics }));
} finally {
  await programs.close();
  await world.uninstall();
  world.client.close();
}
