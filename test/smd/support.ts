import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { type JsonObject, setOwn, stringifyJson } from '../../src/json/index.ts';
import { FieldSet } from '../../src/smd/index.ts';
import type { Random } from '../support/conformance.ts';

/** The oracle that runs the original functions for these tests; its source is test/fixtures/smd/oracle.go.txt. */
export const ORACLE = '/opt/oracle/bin/oracle-smd';

/** Text of the OpenAPI document of a cluster, reduced to a few kinds. */
export const clusterDocument = (): string =>
  gunzipSync(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'smd', 'openapi.json.gz'))).toString(
    'utf8',
  );

export const WIDGET = { group: 'example.com', version: 'v1', kind: 'Widget' };

/** An OpenAPI document. */
export const documentOf = (definitions: JsonObject): JsonObject => ({
  swagger: '2.0',
  info: { title: 'test', version: 'v1' },
  paths: {},
  definitions,
});

/** An OpenAPI document with one custom resource, `Widget`, that has a schema for its `spec`. */
export const widgetDocument = (spec: JsonObject): JsonObject =>
  documentOf({
    'com.example.v1.Widget': {
      type: 'object',
      'x-kubernetes-group-version-kind': [WIDGET],
      properties: {
        apiVersion: { type: 'string' },
        kind: { type: 'string' },
        metadata: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
        spec,
      },
    },
  });

const NAMES = ['a', 'b', 'c', 'd'];

/** A random schema, with all extensions that a custom resource definition may have. */
export function randomSchema(random: Random, depth = 0): JsonObject {
  const inner = (): JsonObject => randomSchema(random, depth + 1);
  const kind = random.int(depth > 3 ? 6 : 14);
  switch (kind) {
    case 0:
      return { type: 'string' };
    case 1:
      return { type: random.pick(['integer', 'number']) };
    case 2:
      return { type: 'boolean' };
    case 3:
      return { 'x-kubernetes-int-or-string': true };
    case 4:
      return random.pick([{}, { 'x-kubernetes-preserve-unknown-fields': true }, { type: 'object' }]);
    case 5:
      return { type: 'string', format: random.pick(['byte', 'date-time', 'int-or-string']) };
    case 6:
    case 7:
      return withMapType(random, { type: 'object', additionalProperties: inner() });
    case 8:
    case 9:
    case 10:
      return struct(random, depth);
    case 11:
      return {
        type: 'array',
        items: inner(),
        'x-kubernetes-list-type': random.pick(['atomic', 'atomic', 'set']),
      };
    case 12:
      return {
        type: 'array',
        items: { type: random.pick(['string', 'integer']) },
        'x-kubernetes-list-type': 'set',
      };
    default: {
      const items = struct(random, depth);
      const properties = items.properties as JsonObject;
      const keys = random.chance(0.4) ? ['a', 'b'] : ['a'];
      for (const key of keys) {
        const type = random.pick(['string', 'integer', 'boolean']);
        const initial = { string: random.pick(['x', '']), integer: 1, boolean: false }[type];
        properties[key] = random.chance(0.5) ? { type, default: initial } : { type };
      }
      return {
        type: 'array',
        items,
        'x-kubernetes-list-type': 'map',
        'x-kubernetes-list-map-keys': keys,
      };
    }
  }
}

function struct(random: Random, depth: number): JsonObject {
  const properties: JsonObject = {};
  for (const name of NAMES) if (random.chance(0.7)) properties[name] = randomSchema(random, depth + 1);
  const schema = { type: 'object', properties };
  if (random.chance(0.15)) Object.assign(schema, { 'x-kubernetes-preserve-unknown-fields': true });
  return withMapType(random, schema);
}

const withMapType = (random: Random, schema: JsonObject): JsonObject =>
  random.chance(0.2) ? { ...schema, 'x-kubernetes-map-type': random.pick(['atomic', 'granular']) } : schema;

const SCALARS = ['x', 'y', '', 0, 1, 2, 80, 1.5, true, false];

/** Any JSON value. */
export function randomValue(random: Random, depth = 0): unknown {
  if (depth > 2 || random.chance(0.5)) return random.pick([...SCALARS, null]);
  if (random.chance(0.4))
    return random.pick([[], [1, 'x'], ['x', 'x'], [{ a: 1 }, { a: 2, b: 'x' }], [null]]);
  return randomObjectOf(random, () => randomValue(random, depth + 1));
}

function randomObjectOf(random: Random, valueAt: (name: string) => unknown): JsonObject {
  const result: JsonObject = {};
  for (const name of [...NAMES, 'x.y/z']) if (random.chance(0.4)) setOwn(result, name, valueAt(name));
  return result;
}

/** A value that mostly fits a schema. */
export function valueFor(random: Random, schema: JsonObject): unknown {
  if (random.chance(0.05)) return random.pick([null, {}, []]);
  if (random.chance(0.004)) return randomValue(random);
  switch (schema.type) {
    case 'string':
      return random.pick(['x', 'y', 'z', '']);
    case 'integer':
      return random.int(4);
    case 'number':
      return random.pick([0, 1, 1.5, 2.5]);
    case 'boolean':
      return random.chance(0.5);
    case 'array':
      return arrayFor(random, schema);
    case 'object':
      break;
    default:
      return 'x-kubernetes-int-or-string' in schema ? random.pick([1, 2, '50%']) : randomValue(random);
  }
  const { additionalProperties, properties } = schema as { [name: string]: JsonObject | undefined };
  if (properties) {
    const result: JsonObject = {};
    for (const name of Object.keys(properties))
      if (random.chance(0.75)) result[name] = valueFor(random, properties[name] as JsonObject);
    if (random.chance('x-kubernetes-preserve-unknown-fields' in schema ? 0.4 : 0.004))
      result.unknown = randomValue(random);
    return result;
  }
  return randomObjectOf(random, () =>
    additionalProperties ? valueFor(random, additionalProperties) : randomValue(random),
  );
}

function arrayFor(random: Random, schema: JsonObject): unknown[] {
  const items = Array.from({ length: random.int(5) }, () => valueFor(random, schema.items as JsonObject));
  if (schema['x-kubernetes-list-type'] === 'atomic' || random.chance(0.1)) return items;
  // Most lists have each item once.
  const keys = (schema['x-kubernetes-list-map-keys'] ?? []) as string[];
  const seen = new Set<string>();
  return items.filter((item) => {
    const isMap = typeof item === 'object' && item !== null;
    if (keys.length > 0 ? !isMap || !keys.some((key) => key in item) : item === null)
      return random.chance(0.02);
    const key = JSON.stringify(keys.length > 0 ? keys.map((name) => (item as JsonObject)[name] ?? 0) : item);
    return !seen.has(key) && seen.add(key);
  });
}

/** A changed copy of a value: some parts are taken from another value for the same schema. */
export function mix(random: Random, a: unknown, b: unknown): unknown {
  if (b === undefined || random.chance(0.35)) return a;
  if (a === undefined || random.chance(0.15)) return b;
  if (Array.isArray(a) && Array.isArray(b)) {
    const items = [...a.filter(() => random.chance(0.85)), ...b.filter(() => random.chance(0.2))];
    if (random.chance(0.3)) items.sort(() => (random.chance(0.5) ? 1 : -1));
    return items;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return b;
  if (Array.isArray(a) || Array.isArray(b)) return b;
  const result: JsonObject = {};
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const merged = mix(random, (a as JsonObject)[name], (b as JsonObject)[name]);
    if (merged !== undefined && random.chance(0.95)) setOwn(result, name, merged);
  }
  return result;
}

/** Some paths of a set, and some of the paths above them. */
export function someFields(random: Random, fields: FieldSet, share = 0.3): FieldSet {
  const result = new FieldSet();
  fields.forEach((path) => {
    if (random.chance(share)) result.insert(path);
    if (random.chance(0.04)) result.insert(path.slice(0, -1 - random.int(3)));
  });
  return result;
}

/** The result of a function or, when it throws, the message of the error. */
export function attempt<T>(work: () => T): T | { error: string } {
  try {
    return work();
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/**
 * The original goes through maps in any order, also when it prints them, and reports only some problems after an
 * unknown field. So error texts only need to have the same characters.
 */
export function comparable({ error, result }: OracleAnswer): unknown {
  const sorted = (text: string): string => [...text].sort().join('');
  if (error !== undefined) return error.includes('field not declared') ? 'unknown field' : sorted(error);
  return JSON.parse(stringifyJson(result), (key, value) => {
    if (key !== 'error' || typeof value !== 'string') return value;
    return value.includes('field not declared') ? 'unknown field' : sorted(value);
  });
}
