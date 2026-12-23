/** Shows what a revision is: a commit with its author and message, the version of a chart, or an image. */
import type { Application, ChartDetails, OCIMetadata, RevisionMetadata } from '../../api/types.ts';
import { api } from '../browser.tsx';
import { useLoaded } from '../hooks.tsx';
import { hasSourceList, sourcesOf } from '../lib/application.ts';
import { isHash, revisionPage, safeUrl, shortRevision } from '../lib/links.ts';
import { path } from '../lib/request.ts';
import { RelativeTime } from '../parts/controls.tsx';

/** What the three kinds of sources tell about a revision, in one form. */
interface RevisionInfo {
  readonly title: string | undefined;
  readonly author: string | undefined;
  readonly time: string | undefined;
  readonly tags: readonly string[];
  readonly page: string | undefined;
}

interface RevisionProps {
  application: Application;
  revision: string;
  /** The position of the source. */
  index: number;
  /** The entry of the history that the revision belongs to. */
  historyId?: number | undefined;
}

function useRevision({ application, revision, index, historyId }: RevisionProps) {
  const { metadata, spec } = application;
  const source = sourcesOf(spec)[index];
  const isOci = source?.repoURL.startsWith('oci://') ?? false;
  const load = async (signal: AbortSignal): Promise<RevisionInfo | undefined> => {
    if (!source) return undefined;
    const base = path`/v1/applications/${metadata.name ?? ''}/revisions/${revision}`;
    const options = {
      query: {
        appNamespace: metadata.namespace,
        // Applications with one source have no positions.
        ...(hasSourceList(spec) || historyId !== undefined ? { sourceIndex: index } : {}),
        ...(historyId === undefined ? {} : { versionId: historyId }),
      },
      signal,
    };
    if (source.chart !== undefined) {
      const details = await api.get<ChartDetails>(`${base}/chartdetails`, options);
      return {
        title: details.description,
        author: details.maintainers?.join(', '),
        time: undefined,
        tags: [],
        page: safeUrl(details.home),
      };
    }
    if (isOci) {
      const details = await api.get<OCIMetadata>(`${base}/ocimetadata`, options);
      return {
        title: details.description,
        author: details.authors,
        time: details.createdAt,
        tags: details.version ? [details.version] : [],
        page: safeUrl(details.docsUrl ?? details.sourceUrl),
      };
    }
    // The server only knows commits by their hash.
    if (!isHash(revision)) return undefined;
    const details = await api.get<RevisionMetadata>(`${base}/metadata`, options);
    return {
      title: details.message?.split('\n')[0],
      author: details.author?.replace(/ *<.*>$/, ''),
      time: details.date ?? undefined,
      tags: details.tags ?? [],
      page: undefined,
    };
  };
  const key = [metadata.namespace, metadata.name, index, revision].join('/');
  return { ...useLoaded(load, [historyId], key), source };
}

/** One or two lines about a revision. Without details it stays at the revision itself. */
export function RevisionLine(props: RevisionProps) {
  const { data, source } = useRevision(props);
  const { revision } = props;
  const url = source ? revisionPage(source.repoURL, revision) : undefined;
  const page = url ?? data?.page;
  const short = shortRevision(revision);
  return (
    <span class="revision">
      <span class="revision-id">
        {page ? (
          <a href={page} target="_blank" rel="noopener noreferrer" class="code-font" title={revision}>
            {short}
          </a>
        ) : (
          <span class="code-font" title={revision}>
            {short}
          </span>
        )}
        {data?.tags.map((tag) => (
          <span key={tag} class="chip">
            {tag}
          </span>
        ))}
      </span>
      {data?.title && (
        <span class="revision-title" title={data.title}>
          {data.title}
        </span>
      )}
      {data && (data.author || data.time) && (
        <span class="muted">
          {data.author}
          {data.time && (
            <>
              {data.author && ', '}
              <RelativeTime time={data.time} />
            </>
          )}
        </span>
      )}
    </span>
  );
}
