/**
 * Writes assets/swagger.json.gz, the description of the REST API that the API server offers at `/swagger.json`, from an
 * Argo CD checkout. The content stays the same byte by byte.
 *
 * Usage: node scripts/swagger-description.ts /path/to/argo-cd
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const checkout = process.argv[2];
if (checkout === undefined) {
  console.error('usage: node scripts/swagger-description.ts /path/to/argo-cd');
  process.exit(2);
}
const description = readFileSync(path.join(checkout, 'assets/swagger.json'));
writeFileSync(
  path.join(import.meta.dirname, '../assets/swagger.json.gz'),
  gzipSync(description, { level: 9 }),
);
