/** Container images used by a resource. */
import { getArray, getPath, getString } from '../json/index.ts';

const CONTAINER_PATHS = [
  ['spec', 'containers'],
  ['spec', 'template', 'spec', 'containers'],
  ['spec', 'jobTemplate', 'spec', 'template', 'spec', 'containers'],
];

/** The images of a pod, or of the pods a workload creates. Init containers do not count, as in the original. */
export function imagesOf(object: unknown): string[] {
  const path = CONTAINER_PATHS.find((candidate) => Array.isArray(getPath(object, ...candidate)));
  if (path === undefined) return [];
  return getArray(object, ...path)
    .filter((container) => typeof getPath(container, 'image') === 'string')
    .map((container) => getString(container, 'image'));
}
