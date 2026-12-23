/** Which files of a repository matter for an application, from its `manifest-generate-paths` annotation. */
import { posix } from 'node:path';
import type { Application, ApplicationSource } from '../api/types.ts';
import { matchPath } from '../glob/index.ts';
import { annotationOf } from '../kube/types.ts';
import { MANIFEST_GENERATE_PATHS_ANNOTATION, sameSource, syncSourceOf } from './index.ts';

/** Paths in the repository whose changes concern a source of the application; empty when all changes do. */
export function refreshPathsOf(application: Application, source: ApplicationSource): string[] {
  const hydrator = application.spec.sourceHydrator;
  if (hydrator && sameSource(source, syncSourceOf(hydrator))) return [source.path ?? ''];
  return (annotationOf(application, MANIFEST_GENERATE_PATHS_ANNOTATION) ?? '')
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item) => (item.startsWith('/') ? item.slice(1) : cleanPath(posix.join(source.path ?? '', item))));
}

const cleanPath = (path: string): string => posix.normalize(path).replace(/(?<=.)\/$/, '');

/** True when one of the changed files is a refresh path or below one. Without either list everything counts. */
export function haveRelevantChanges(
  refreshPaths: readonly string[],
  changedFiles: readonly string[],
): boolean {
  if (changedFiles.length === 0 || refreshPaths.length === 0) return true;
  const roots = refreshPaths.map(absolute);
  return changedFiles.map(absolute).some((file) => roots.some((root) => isAtOrBelow(file, root)));
}

const absolute = (path: string): string => (path.startsWith('/') ? path : `/${path}`);

function isAtOrBelow(file: string, root: string): boolean {
  const parent = cleanPath(root);
  if (file === root || parent === '/') return true;
  const directory = posix.dirname(posix.normalize(file));
  return `${directory}/`.startsWith(`${parent}/`) || matchesPattern(root, file);
}

function matchesPattern(pattern: string, file: string): boolean {
  try {
    return matchPath(pattern, file);
  } catch {
    return false;
  }
}
