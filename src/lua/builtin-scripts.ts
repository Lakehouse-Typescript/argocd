/** Argo CD's own Lua scripts (`resource_customizations`), shipped as one JSON file and read on first use. */

import { readFileSync } from 'node:fs';
import { ArgoError } from '../errors.ts';

/** Scripts for one kind of resource. */
export interface BuiltinScripts {
  health?: string;
  /** Lists the available actions. */
  discovery?: string;
  /** Action scripts by name. */
  actions?: Record<string, string>;
}

// `src/lua` and `dist/lua` are equally far from the package root.
const ASSET = new URL('../../assets/lua-scripts.json', import.meta.url);

interface Loaded {
  /** By `group/Kind`. */
  exact: Map<string, BuiltinScripts>;
  /** Health scripts for groups or kinds with a wildcard, in the order in which they are tried. */
  wildcards: { pattern: RegExp; health: string }[];
}

let loaded: Loaded | undefined;

function load(): Loaded {
  let scripts: Record<string, BuiltinScripts>;
  try {
    scripts = JSON.parse(readFileSync(ASSET, 'utf8'));
  } catch (error) {
    throw new ArgoError('INTERNAL', `cannot read the built-in Lua scripts from ${ASSET.pathname}`, {
      cause: error,
    });
  }
  const exact = new Map(Object.entries(scripts));
  const wildcards: Loaded['wildcards'] = [];
  for (const key of [...exact.keys()].filter((name) => name.includes('_')).sort()) {
    const health = exact.get(key)?.health;
    if (health !== undefined) {
      const parts = key.split('_').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      wildcards.push({ pattern: new RegExp(`^${parts.join('[^/]*')}$`), health });
    }
  }
  return { exact, wildcards };
}

/** Scripts registered for exactly this `group/Kind`. */
export function builtinScripts(key: string): BuiltinScripts | undefined {
  loaded ??= load();
  return loaded.exact.get(key);
}

/** The health script for a `group/Kind`: its own one, or the first whose wildcard matches. */
export function builtinHealthScript(key: string): string | undefined {
  loaded ??= load();
  return loaded.exact.get(key)?.health ?? loaded.wildcards.find(({ pattern }) => pattern.test(key))?.health;
}
