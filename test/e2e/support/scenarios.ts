/** The scenarios: each directory of the original's end-to-end tests, and some special ones. */
import { readdirSync } from 'node:fs';
import type { Scenario, Step } from './scenario.ts';
import { DEFINITIONS, SPECIAL_SCENARIOS } from './special-scenarios.ts';
import { REPOSITORY } from './world.ts';

const LIFE: readonly Step[] = [{ do: 'sync' }, { do: 'lose' }, { do: 'sync' }, { do: 'delete' }];
/** Directories that need something else than a Git repository and a cluster. */
const SKIPPED = /^(\.|cmp-|https-|ssh-|git-submodule|ksonnet|openshift|slow-manifest|data\.go|aggregated-)/;

/** Directories that create the same objects. */
const GROUPS: readonly [paths: RegExp, name: string][] = [
  [/^cluster-role/, 'cluster-role'],
  // Also a chart that lists what the cluster serves.
  [/^(bad-servicecatalog|crd-|duplicated-resources|multi-sync|helm3?-crd|helm-api-versions)/, DEFINITIONS],
  [/^guestbook-with-.*namespace-manifest/, 'guestbook-with-namespace'],
  [/^multi-namespace/, 'multi-namespace'],
];

const directories = readdirSync(process.env.TESTDATA ?? '/home/user/argoproj/argo-cd/test/e2e/testdata')
  .filter((name) => !SKIPPED.test(name))
  .sort();

export const SCENARIOS: readonly Scenario[] = [
  ...directories.map((path) => ({
    name: path.replaceAll('_', '-').toLowerCase(),
    spec: { source: { repoURL: REPOSITORY, path, targetRevision: 'main' } },
    group: GROUPS.find(([paths]) => paths.test(path))?.[1] ?? path,
    steps: LIFE,
  })),
  ...SPECIAL_SCENARIOS,
];
