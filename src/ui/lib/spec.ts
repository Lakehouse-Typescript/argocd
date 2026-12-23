/** Reads and changes the spec of applications in forms and as YAML. */
import type { Application, ApplicationSource } from '../../api/types.ts';
import { isObject } from '../../json/index.ts';
import { isEmpty, withoutEmptyRows } from './documents.ts';

/** Where the manifests come from. */
export type SourceKind = 'git' | 'helm' | 'oci';

/** What makes manifests out of the files. */
export type SourceTool = 'helm' | 'kustomize' | 'directory' | 'plugin';
const TOOLS: readonly SourceTool[] = ['helm', 'kustomize', 'directory', 'plugin'];

export function kindOf({ repoURL, chart }: ApplicationSource): SourceKind {
  if (repoURL.startsWith('oci://')) return 'oci';
  return chart === undefined ? 'git' : 'helm';
}

/** The tool that the settings of a source demand. Without one the server looks at the files. */
export const toolOf = (source: ApplicationSource): SourceTool | undefined =>
  source.chart !== undefined ? 'helm' : TOOLS.find((tool) => source[tool] !== undefined);

/** The tool by the name that the repository server gives it. */
export const toolByType = (type: string | undefined): SourceTool | undefined =>
  TOOLS.find((tool) => tool === type?.toLowerCase());

/** Leaves out the settings that say nothing, as the forms leave them behind. */
export function tidySource(source: ApplicationSource): ApplicationSource {
  const result = withoutEmptyRows(source);
  for (const tool of TOOLS) {
    const settings: unknown = result[tool];
    if (!isObject(settings)) continue;
    const kept = Object.entries(settings).filter(([, value]) => !isEmpty(value));
    if (kept.length === 0) delete result[tool];
    else Object.assign(result, { [tool]: Object.fromEntries(kept) });
  }
  for (const key of ['path', 'targetRevision', 'ref', 'name'] as const)
    if (result[key] === '') delete result[key];
  return result;
}

/** An application with tidy sources and without empty parts of the sync policy. */
export function tidyApplication(application: Application): Application {
  const { source, sources, syncPolicy, info, ...spec } = withoutEmptyRows(application.spec);
  const { automated, syncOptions, ...policy } = syncPolicy ?? {};
  const tidyPolicy = {
    ...policy,
    ...(automated ? { automated } : {}),
    ...(syncOptions && syncOptions.length > 0 ? { syncOptions } : {}),
  };
  return {
    ...application,
    spec: {
      ...spec,
      ...(info && info.length > 0 ? { info } : {}),
      ...(source ? { source: tidySource(source) } : {}),
      ...(sources ? { sources: sources.map(tidySource) } : {}),
      ...(Object.keys(tidyPolicy).length > 0 ? { syncPolicy: tidyPolicy } : {}),
    },
  };
}

/** What the forms check before they ask the server. Returns the first problem. */
export function problemOf({ metadata, spec }: Application): string | undefined {
  if (!metadata.name) return 'The application needs a name';
  if (!spec.project) return 'Choose a project';
  const sources = spec.sources ?? (spec.source ? [spec.source] : []);
  if (sources.length === 0 && !spec.sourceHydrator) return 'The application needs a source';
  for (const source of sources) {
    if (!source.repoURL) return 'Enter the address of the repository';
    if (source.chart === '') return 'Enter the name of the chart';
    if (source.chart && !source.targetRevision) return 'Choose a version of the chart';
  }
  const { server, name } = spec.destination;
  if (!server && !name) return 'Choose a cluster';
  if (server && name) return 'Name the cluster either by its address or by its name';
  return undefined;
}

/** A new application, before anything was filled in. */
export const newApplication = (): Application => ({
  metadata: { name: '' },
  spec: {
    project: 'default',
    source: { repoURL: '', path: '', targetRevision: 'HEAD' },
    destination: { server: 'https://kubernetes.default.svc', namespace: '' },
  },
});
