/** Files that belong to this package. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The web user interface, both for the published package and for its sources. */
export function uiDirectory(): string {
  const published = join(import.meta.dirname, '../ui');
  return existsSync(join(published, 'index.html')) ? published : join(import.meta.dirname, '../../dist/ui');
}
