/** Shows how two recordings differ. Usage: node test/e2e/compare.ts <original> <other> [scenario…] */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { compareRecordings, type Recording } from './support/compare.ts';

const [original = '', other = '', ...names] = process.argv.slice(2);
const read = (file: string): Recording => {
  const bytes = readFileSync(file);
  return JSON.parse(String(file.endsWith('.gz') ? gunzipSync(bytes) : bytes)) as Recording;
};
for (const [name, list] of Object.entries(compareRecordings(read(other), read(original))))
  if (names.length === 0 || names.includes(name)) console.log(`${name}\n  ${list.join('\n  ')}`);
