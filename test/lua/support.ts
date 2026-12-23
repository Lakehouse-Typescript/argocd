/** Helpers of the Lua tests: the recorded programs and calls, and running them in the shape the oracle answers. */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isArgoError } from '../../src/errors.ts';
import { type JsonObject, stringifyJson } from '../../src/json/index.ts';
import { toLua } from '../../src/lua/convert.ts';
import { type LuaOptions, runScript } from '../../src/lua/engine.ts';
import {
  executeHealthLua,
  executeResourceAction,
  executeResourceActionDiscovery,
  getHealthScript,
  getResourceAction,
  getResourceActionDiscovery,
  getResourceHealth,
  type LuaHealthStatus,
  type ResourceOverrides,
} from '../../src/lua/index.ts';
import { LuaTable, type LuaValue, toLuaString, typeName } from '../../src/lua/value.ts';

export const FIXTURES = path.join(import.meta.dirname, '../fixtures/lua');

/** Reads a gzipped JSON fixture. */
export function readFixture(name: string): unknown {
  return JSON.parse(gunzipSync(readFileSync(path.join(FIXTURES, name))).toString());
}

/** What a program returned or the error it ended with. Strings hold one character per byte. */
export interface Outcome {
  result?: unknown;
  error?: string;
}

/** A program that both implementations run. */
export interface Program {
  name: string;
  script: string;
  /** Whether the program sees all standard libraries. */
  openLibs: boolean;
}

/** Reads the programs of `programs/*.lua`, by file. A line `--- name` starts a program. */
export function readPrograms(): Map<string, Program[]> {
  const dir = path.join(FIXTURES, 'programs');
  const files = new Map<string, Program[]>();
  for (const file of readdirSync(dir).sort()) {
    const parts = readFileSync(path.join(dir, file), 'utf8').split(/^--- (.*)\n/m);
    const programs: Program[] = [];
    for (let i = 1; i < parts.length; i += 2) {
      programs.push({ name: parts[i]!, script: parts[i + 1]!, openLibs: file !== 'safe.lua' });
    }
    files.set(file, programs);
  }
  return files;
}

/** Describes a Lua value as JSON; a table becomes its entries in iteration order and its length. */
export function describeValue(value: LuaValue, depth = 0): unknown {
  switch (typeof value) {
    case 'undefined':
      return null;
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (Object.is(value, -0)) {
        return { num: '-0' };
      }
      return Number.isFinite(value)
        ? value
        : { num: Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf' };
    default:
      break;
  }
  if (!(value instanceof LuaTable) || depth > 6) {
    return { type: typeName(value) };
  }
  value.prepare();
  const table: [unknown, unknown][] = [];
  for (let at = value.nextPosition(-1); at >= 0; at = value.nextPosition(at)) {
    table.push([describeValue(value.keyAt(at), depth + 1), describeValue(value.valueAt(at), depth + 1)]);
  }
  return { len: value.length(), table };
}

/** Runs a program in the state that Argo CD prepares and describes everything it returns. */
export function runProgram({ script, openLibs }: Program, obj: unknown = {}, options?: LuaOptions): Outcome {
  return outcomeOf(() => {
    const globals: [string, LuaValue][] = [
      ['actionParams', new LuaTable()],
      ['obj', toLua(obj)],
    ];
    return runScript(script, globals, openLibs, options).map((value) => describeValue(value));
  });
}

/** Any error other than the ones that this module promises fails the test. */
function outcomeOf(run: () => unknown): Outcome {
  try {
    return { result: run() };
  } catch (error) {
    if (!isArgoError(error, 'LUA_FAILED') || error.cause !== undefined) {
      throw error;
    }
    return { error: toLuaString(error.message) };
  }
}

/** Makes outcomes comparable: addresses of functions and tables differ from run to run. */
export function withoutAddresses(outcome: unknown): unknown {
  return JSON.parse(stringifyJson(outcome).replace(/0x[0-9a-f]{6,}/g, '0x…'));
}

/** A call of one function of Argo CD's `util/lua`. */
export type ArgoCall = { name: string; object?: JsonObject } & (
  | { kind: 'health'; script: string; openLibs?: boolean }
  | { kind: 'resourceHealth' | 'healthScript' | 'discoveryScripts'; overrides: ResourceOverrides }
  | { kind: 'actionScript'; action: string; overrides: ResourceOverrides }
  | { kind: 'action'; script: string; parameters?: Record<string, string> }
  | { kind: 'discovery'; scripts: string[] }
);

/** Performs a call and brings the result into the form in which Go writes it as JSON. */
export function performCall(call: ArgoCall): Outcome {
  const { object = {} } = call;
  return outcomeOf(() => {
    switch (call.kind) {
      case 'health':
        return withoutEmpty(executeHealthLua(object, call.script, { useOpenLibs: call.openLibs ?? false }));
      case 'resourceHealth':
        return withoutEmpty(getResourceHealth(object, call.overrides));
      case 'healthScript':
        return getHealthScript(object, call.overrides);
      case 'discoveryScripts':
        return getResourceActionDiscovery(object, call.overrides);
      case 'actionScript': {
        const { name, actionLua } = getResourceAction(object, call.action, call.overrides);
        return { name, 'action.lua': actionLua };
      }
      case 'action':
        return executeResourceAction(object, call.script, call.parameters);
      default:
        return executeResourceActionDiscovery(object, call.scripts).sort((a, b) =>
          a.name < b.name ? -1 : 1,
        );
    }
  });
}

function withoutEmpty(health: LuaHealthStatus | null): unknown {
  return health && Object.fromEntries(Object.entries(health).filter(([, text]) => text !== ''));
}
