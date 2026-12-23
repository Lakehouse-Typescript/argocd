/** Lists that help to fill in forms: projects, repositories, clusters, revisions. Forms work without them too. */
import type { AppProjectList, ClusterList, RepositoryList } from '../api/types.ts';
import type { HelmChart, HelmChartsResponse, Refs } from '../repo/types.ts';
import type { AppInfo, RepoAppsResponse } from '../rpc/messages.ts';
import { api } from './browser.tsx';
import { useDelayed, useLoaded } from './hooks.tsx';
import { path } from './lib/request.ts';

/** Loads suggestions. People may lack the right to list them, which is no error of the form. */
function useSuggestions<T>(
  load: (signal: AbortSignal) => Promise<T[] | undefined>,
  key: string,
): readonly T[] {
  return useLoaded(load, [], key).data ?? [];
}

export const useProjectNames = (): readonly string[] =>
  useSuggestions(async (signal) => {
    const { items } = await api.get<AppProjectList>('/v1/projects', {
      query: { fields: 'items.metadata.name' },
      signal,
    });
    return items?.flatMap(({ metadata }) => metadata.name ?? []);
  }, 'projects');

export const useClusters = () =>
  useSuggestions(
    async (signal) => (await api.get<ClusterList>('/v1/clusters', { signal })).items ?? [],
    'clusters',
  );

export const useRepositories = () =>
  useSuggestions(
    async (signal) => (await api.get<RepositoryList>('/v1/repositories', { signal })).items ?? [],
    'repositories',
  );

/** What a source names so far. */
export interface SourcePlace {
  readonly repoURL: string;
  readonly chart?: string | undefined;
  readonly revision?: string | undefined;
  readonly project?: string | undefined;
}

const isOci = (repository: string): boolean => repository.startsWith('oci://');

/** Branches and tags of a repository, or the versions of a chart. */
export function useRevisions({ repoURL, chart, project }: SourcePlace): readonly string[] {
  const repository = useDelayed(repoURL.trim(), 400);
  return useSuggestions(
    async (signal) => {
      if (repository === '') return [];
      const query = { appProject: project };
      if (chart !== undefined) {
        const charts = await listCharts(repository, project, signal);
        return charts.find(({ name }) => name === chart)?.versions;
      }
      const url = isOci(repository)
        ? path`/v1/repositories/${repository}/oci-tags`
        : path`/v1/repositories/${repository}/refs`;
      const { branches, tags } = await api.get<Refs>(url, { query, signal });
      return [...(isOci(repository) ? [] : ['HEAD']), ...(branches ?? []), ...(tags ?? [])];
    },
    ['revisions', repository, chart ?? '', project ?? ''].join(' '),
  );
}

async function listCharts(
  repository: string,
  project: string | undefined,
  signal: AbortSignal,
): Promise<HelmChart[]> {
  const { items } = await api.get<HelmChartsResponse>(path`/v1/repositories/${repository}/helmcharts`, {
    query: { appProject: project },
    signal,
  });
  return items ?? [];
}

/** The charts of a Helm repository. */
export function useCharts({ repoURL, chart, project }: SourcePlace): readonly HelmChart[] {
  const repository = useDelayed(repoURL.trim(), 400);
  return useSuggestions<HelmChart>(
    async (signal) =>
      repository === '' || chart === undefined ? [] : listCharts(repository, project, signal),
    ['charts', repository, chart === undefined, project ?? ''].join(' '),
  );
}

/** The directories of a repository that contain an application, with what they contain. */
export function useDirectories({ repoURL, chart, revision = '', project }: SourcePlace): readonly AppInfo[] {
  const repository = useDelayed(repoURL.trim(), 400);
  const target = useDelayed(revision.trim(), 400);
  return useSuggestions(
    async (signal) => {
      if (repository === '' || chart !== undefined || isOci(repository)) return [];
      const { items } = await api.get<RepoAppsResponse>(path`/v1/repositories/${repository}/apps`, {
        query: { revision: target, appProject: project },
        signal,
      });
      return items;
    },
    ['directories', repository, target, project ?? '', chart !== undefined].join(' '),
  );
}
