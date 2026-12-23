/**
 * Writes assets/lua-scripts.json from the `resource_customizations` directory of an Argo CD checkout.
 *
 * Usage: node scripts/lua-builtin-scripts.ts /path/to/argo-cd
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BuiltinScripts } from '../src/lua/builtin-scripts.ts';

const checkout = process.argv[2];
if (checkout === undefined) {
  console.error('usage: node scripts/lua-builtin-scripts.ts /path/to/argo-cd');
  process.exit(2);
}
const root = path.join(checkout, 'resource_customizations');
const scripts: Record<string, BuiltinScripts> = {};
for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
  const match =
    /^(?<key>[^/]+\/[^/]+)\/(?:(?<health>health)|actions\/(?:(?<discovery>discovery)|(?<action>[^/]+)\/action))\.lua$/.exec(
      file.replaceAll(path.sep, '/'),
    );
  if (match?.groups === undefined) continue;
  const { key = '', health, discovery, action } = match.groups;
  const text = readFileSync(path.join(root, file), 'utf8');
  scripts[key] ??= {};
  const entry = scripts[key];
  if (health !== undefined) entry.health = text;
  else if (discovery !== undefined) entry.discovery = text;
  else if (action !== undefined) (entry.actions ??= {})[action] = text;
}

const lines = Object.entries(scripts).map(
  ([key, entry]) => `${JSON.stringify(key)}:${JSON.stringify(entry)}`,
);
writeFileSync(path.join(import.meta.dirname, '../assets/lua-scripts.json'), `{\n${lines.join(',\n')}\n}\n`);
console.log(`${lines.length} kinds`);
