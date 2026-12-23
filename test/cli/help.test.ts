import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type Case, compareWithOriginal } from './support/compare.ts';

interface CommandInfo {
  readonly path: string;
  readonly commands?: readonly CommandInfo[];
}

const TREE = join(import.meta.dirname, '..', 'fixtures', 'cli', 'commands.json.gz');

const paths = ({ path, commands = [] }: CommandInfo): string[] => [path, ...commands.flatMap(paths)];

const all = paths(JSON.parse(gunzipSync(readFileSync(TREE)).toString('utf8')) as CommandInfo);

compareWithOriginal(
  'help',
  Object.fromEntries(
    all.map((path): [string, Case] => [
      path,
      { args: [...path.split(' ').slice(1), '--help'], config: null },
    ]),
  ),
);
