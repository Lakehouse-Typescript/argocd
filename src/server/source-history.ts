/** Which sources belong to an application. */
import type { Application, ApplicationSource } from '../api/types.ts';
import { drySourceOf, sameSource, sourcesOf, syncSourceOf } from '../application/index.ts';

/**
 * True when a source is one of an application now, or was synced before. The target revision of an earlier source is
 * the commit that was synced, as a branch moves on.
 *
 * @param index Which one of several sources was synced before.
 * @param versionId The entry in the history that has several sources. They change together, so one entry must fit.
 */
export function isSourceInHistory(
  { spec, status }: Application,
  source: ApplicationSource,
  index: number,
  versionId: number,
): boolean {
  const { sourceHydrator } = spec;
  if (sourceHydrator)
    return [drySourceOf(sourceHydrator), syncSourceOf(sourceHydrator)].some((one) => sameSource(source, one));
  if (sourcesOf(spec).some((one) => sameSource(source, one))) return true;
  return (status?.history ?? []).some((entry) => {
    const { sources = [], revisions = [] } = entry;
    if (sources.length === 0) return isAt(entry.source, entry.revision, source);
    return entry.id === versionId && isAt(sources[index], revisions[index], source);
  });
}

const isAt = (
  earlier: ApplicationSource | undefined,
  revision: string | undefined,
  source: ApplicationSource,
): boolean => earlier !== undefined && sameSource(source, { ...earlier, targetRevision: revision ?? '' });
