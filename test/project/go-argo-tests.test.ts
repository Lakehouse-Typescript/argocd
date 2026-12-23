/** The unit tests of `util/argo` and `util/security` about projects, names and filters, replayed from a recording. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  Application,
  ApplicationSet,
  ApplicationSource,
  ApplicationSpec,
  AppProject,
  RefTarget,
  RepoCreds,
  Repository,
} from '../../src/api/types.ts';
import {
  appInstanceName,
  filterAppSetsByProjects,
  filterByCluster,
  filterByName,
  filterByNames,
  filterByPath,
  filterByProjects,
  filterByRepo,
  getPermittedRepos,
  getPermittedReposCredentials,
  getRefSources,
  getSyncedRefSources,
  instanceNameFromQualified,
  isNamespaceEnabled,
  mergeGlobalProject,
  normalizeApplicationSpec,
  normalizeSource,
  parseInstanceName,
  parseQualifiedName,
  rbacName,
  validateManagedByUrl,
} from '../../src/project/index.ts';
import { causeText } from '../../src/settings/status-error.ts';
import {
  type RecordedCall,
  type Replay,
  recordedCalls,
  recordedError,
  replayAll,
} from '../settings/recorded.ts';

const result = (call: RecordedCall, index = 0): unknown => call.results?.[index];
const list = <T>(value: unknown): T[] => (value as T[] | null) ?? [];

/** Compares a filter on applications. */
const filter =
  (select: (apps: Application[], wanted: never) => readonly Application[]): Replay =>
  (call) => [select(list(call.args[0]), (call.args[1] ?? []) as never), list(result(call))];

test('does what the Go tests expect', () => {
  replayAll(
    'project/argo-tests',
    {
      FilterByProjects: filter(filterByProjects),
      FilterByProjectsP: filter(filterByProjects),
      FilterByNamesP: filter(filterByNames),
      FilterByRepo: filter(filterByRepo),
      FilterByRepoP: filter(filterByRepo),
      FilterByPath: filter(filterByPath),
      FilterByCluster: filter(filterByCluster),
      FilterAppSetsByProjects: (call) => [
        filterAppSetsByProjects(list<ApplicationSet>(call.args[0]), list(call.args[1])),
        list(result(call)),
      ],
      FilterByName: (call) => {
        try {
          return [filterByName(list<Application>(call.args[0]), call.args[1] as string), list(result(call))];
        } catch (error) {
          return [causeText(error), recordedError(call)];
        }
      },
      ParseFromQualifiedName: (call) => {
        const { name, namespace } = parseQualifiedName(call.args[0] as string, call.args[1] as string);
        return [[name, namespace], call.results];
      },
      ParseInstanceName: (call) => {
        const { name, namespace } = parseInstanceName(call.args[0] as string, call.args[1] as string);
        return [[name, namespace], call.results];
      },
      AppInstanceName: (call) => {
        const [name, namespace, defaultNamespace] = call.args as [string, string, string];
        return [appInstanceName(name, namespace, defaultNamespace), result(call)];
      },
      InstanceNameFromQualified: (call) => [
        instanceNameFromQualified(call.args[0] as string, call.args[1] as string),
        result(call),
      ],
      RBACName: (call) => {
        const [defaultNamespace, project, namespace, name] = call.args as [string, string, string, string];
        return [rbacName(defaultNamespace, project, namespace, name), result(call)];
      },
      IsNamespaceEnabled: (call) => [
        isNamespaceEnabled(call.args[0] as string, call.args[1] as string, list(call.args[2])),
        result(call),
      ],
      GetPermittedRepos: (call) => [
        getPermittedRepos(call.args[0] as AppProject, list<Repository>(call.args[1])),
        list(result(call)),
      ],
      GetPermittedReposCredentials: (call) => [
        getPermittedReposCredentials(call.args[0] as AppProject, list<RepoCreds>(call.args[1])),
        list(result(call)),
      ],
      ValidateManagedByURL: (call) => [validateManagedByUrl(call.args[0] as Application), result(call)],
      NormalizeSource: (call) => [normalizeSource(call.args[0] as ApplicationSource), result(call)],
      NormalizeApplicationSpec: (call) => [
        normalizeApplicationSpec(call.args[0] as ApplicationSpec),
        result(call),
      ],
      mergeVirtualProject: (call) => [
        mergeGlobalProject(call.args[0] as AppProject, call.args[1] as AppProject),
        result(call),
      ],
      GetSyncedRefSources: (call) => {
        const [targets, sources, revisions] = call.args as [
          Record<string, RefTarget>,
          ApplicationSource[],
          string[],
        ];
        const synced = getSyncedRefSources(new Map(Object.entries(targets)), sources, revisions ?? []);
        return [Object.fromEntries(synced), result(call)];
      },
    },
    [
      'ContainsSyncResource', // part of src/sync
      'FilterByNameP',
      'GetAppVirtualProject',
      'GetRefSources', // below
      'IncludeResource', // part of src/sync
      'MatchesNameFilter',
      'parseName',
      'validateSourceHydrator', // see fuzz.test.ts
      'validateSourcePermissions',
    ],
  );
});

test('finds the sources that others refer to', async () => {
  for (const call of recordedCalls('project/argo-tests').filter(({ f }) => f === 'GetRefSources')) {
    const [, sources, project, , revisions] = call.args as [
      null,
      ApplicationSource[],
      string,
      null,
      string[],
    ];
    const expected = result(call) as Record<string, RefTarget> | null;
    const wanted = recordedError(call);
    const find = async (url: string): Promise<Repository> => {
      if (expected === null) throw new Error(wanted.replace(/^failed to get repository \S+: /, ''));
      return Object.values(expected).find(({ Repo }) => Repo.repo === url)?.Repo ?? { repo: url };
    };
    if (wanted !== '')
      await assert.rejects(getRefSources(sources, project, find, revisions ?? []), { message: wanted });
    else
      assert.deepEqual(
        Object.fromEntries(await getRefSources(sources, project, find, revisions ?? [])),
        expected,
      );
  }
});
