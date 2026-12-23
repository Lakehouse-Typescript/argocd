/** What the repositories know about the revisions of an application. */
import type {
  Application,
  ApplicationSource,
  ChartDetails,
  OCIMetadata,
  RevisionMetadata,
} from '../../api/types.ts';
import { sourcesOf } from '../../application/index.ts';
import { effectiveSourceIntegrity } from '../../project/index.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { invalid, type Parts, step } from './context.ts';

/** The sources that an application has now, or had when it was deployed under an ID. */
function sourcesAt({ spec, status }: Application, versionId: number | undefined): ApplicationSource[] {
  if (versionId === undefined) return sourcesOf(spec);
  const { history = [] } = status ?? {};
  if (history.length === 0) throw invalid(`version ID ${versionId} not found because the app has no history`);
  const entry = history.find(({ id = 0 }) => id === versionId);
  if (entry === undefined) throw invalid(`revision history not found for version ID ${versionId}`);
  if (entry.sources && entry.sources.length > 0) return entry.sources;
  return [entry.source ?? { repoURL: '' }];
}

/** The source that a query asks about, the first one by default. */
const wantedSource = (
  application: Application,
  { sourceIndex = 0, versionId }: messages.RevisionMetadataQuery,
): Promise<ApplicationSource> =>
  step('error getting app source by source index and version ID', async () => {
    const sources = await step('error getting source by version ID', () => sourcesAt(application, versionId));
    const source = sources[sourceIndex];
    if (source !== undefined) return source;
    const count = sources.length === 1 ? 'is only 1 source' : `are only ${sources.length} sources`;
    throw invalid(`source index ${sourceIndex} not found because there ${count}`);
  });

/** Author, date, message and tags of a commit. */
export async function getRevisionMetadata(
  { context, finder }: Parts,
  query: messages.RevisionMetadataQuery,
  call: ServerCall,
): Promise<RevisionMetadata> {
  // Clients ask for a new entry of the history as soon as they see it, so this must not be an older version.
  const { application, project } = await finder.stored(call, 'get', query);
  const source = await wantedSource(application, query);
  const repo = await step('error getting repository by URL', () =>
    context.database.getRepository(source.repoURL, project.metadata.name ?? ''),
  );
  const sourceIntegrity = effectiveSourceIntegrity(project, context.logger);
  const request = {
    repo,
    revision: query.revision ?? '',
    checkSignature: sourceIntegrity !== undefined,
    ...(sourceIntegrity && { sourceIntegrity }),
  };
  return context.repoService.getRevisionMetadata(request, { signal: call.signal });
}

/** Description, home page and maintainers of a version of a chart. */
export async function getRevisionChartDetails(
  { context, finder }: Parts,
  query: messages.RevisionMetadataQuery,
  call: ServerCall,
): Promise<ChartDetails> {
  const { application } = await finder.known(call, 'get', query);
  const source = await wantedSource(application, query);
  if (!source.chart) throw invalid(`no chart found for application: ${query.name}`);
  const repo = await step('error getting repository by URL', () =>
    context.database.getRepository(source.repoURL, application.spec.project ?? ''),
  );
  const request = { repo, name: source.chart, revision: query.revision ?? '' };
  return context.repoService.getRevisionChartDetails(request, { signal: call.signal });
}

/** Annotations of an OCI artifact. */
export async function getOciMetadata(
  { context, finder }: Parts,
  query: messages.RevisionMetadataQuery,
  call: ServerCall,
): Promise<OCIMetadata> {
  const { application, project } = await finder.known(call, 'get', query);
  const source = await wantedSource(application, query);
  const repo = await step('error getting repository by URL', () =>
    context.database.getRepository(source.repoURL, project.metadata.name ?? ''),
  );
  const request = { repo, name: source.chart ?? '', revision: query.revision ?? '' };
  return context.repoService.getOciMetadata(request, { signal: call.signal });
}
