/** Generates random but well-formed Kubernetes objects from the type schema. */
import type { JsonObject } from '../../src/json/index.ts';
import { type FieldSchema, type StructSchema, structById, structForKind } from '../../src/kube/typed.ts';
import type { Random } from './conformance.ts';

const WORDS = ['web', 'api', 'db', 'cache', 'a', 'b', 'c'];
const ENUMS: Record<string, readonly string[]> = {
  type: [
    '',
    'RollingUpdate',
    'Recreate',
    'OnDelete',
    'ClusterIP',
    'NodePort',
    'LoadBalancer',
    'Opaque',
    'Container',
    'Resource',
  ],
  protocol: ['', 'TCP', 'UDP'],
  image: [
    'nginx',
    'nginx:1.2',
    'nginx:latest',
    'reg.io:5000/a/b',
    `a/b@sha256:${'ab'.repeat(32)}`,
    '',
    'Bad Image',
  ],
  sessionAffinity: ['', 'None', 'ClientIP'],
  imagePullPolicy: ['', 'Always'],
  apiVersion: ['', 'v1'],
  kind: ['User', 'Group', 'ServiceAccount', 'Shared'],
  restartPolicy: ['', 'Always', 'Never'],
};
const QUANTITIES = [
  '1',
  '1000m',
  '100m',
  '1Gi',
  '1024Mi',
  '0.5',
  '1500Mi',
  '1e3',
  '2k',
  '0',
  '1.5Gi',
  '100M',
  '0.1234567891',
  '12Ki',
];

function value(random: Random, field: FieldSchema, type: string, depth: number): unknown {
  switch (type[0]) {
    case '*':
      return value(random, field, type.slice(1), depth);
    case '@':
      return structValue(random, structById(type.slice(1)), depth + 1);
    case '[': {
      const count = field.name === 'policies' ? 1 : random.int(depth > 4 ? 2 : 4);
      const items = Array.from({ length: count }, () => value(random, field, type.slice(1), depth + 1));
      if (field.mergeKey === '') return field.patchStrategies.includes('merge') ? [...new Set(items)] : items;
      // Lists may repeat a merge key: services do, with one port for both TCP and UDP.
      const unique = random.chance(0.8);
      const seen = new Set<unknown>();
      return items.filter((item) => {
        const object = item as JsonObject;
        object[field.mergeKey] ??= field.mergeKey.toLowerCase().includes('port')
          ? 1 + random.int(5)
          : random.pick(WORDS);
        if ((unique && seen.has(object[field.mergeKey])) || object[field.mergeKey] === '') return false;
        seen.add(object[field.mergeKey]);
        return true;
      });
    }
    case '{':
      return Object.fromEntries(
        Array.from({ length: random.int(4) }, () => [
          type === '{q' ? random.pick(['cpu', 'memory']) : random.pick(WORDS),
          value(random, field, type.slice(1), depth + 1),
        ]),
      );
    case 's':
      return random.pick(ENUMS[field.name] ?? ['', ...WORDS, ...WORDS]);
    case 'b':
      return random.chance(0.5);
    case 'i':
      return random.pick([0, 1, 2, 3, 80, 443]);
    case 'f':
      return random.pick([0, 1.5, 2]);
    case 'y':
      return Buffer.from(random.pick(WORDS)).toString('base64');
    case 'q':
      return random.pick(QUANTITIES);
    case 'x':
      return random.pick([0, 1, 8080, 'http', '25%', '']);
    case 't':
      return random.pick(['2024-01-02T03:04:05Z', '2024-01-02T03:04:05+02:00', null]);
    case 'T':
      return '2024-01-02T03:04:05.123456Z';
    case 'd':
      return '1h0m0s';
    default:
      return { any: random.pick(WORDS) };
  }
}

function structValue(random: Random, struct: StructSchema, depth: number): JsonObject {
  const result: JsonObject = {};
  const optional = depth <= 1 ? 0.8 : Math.max(0.05, Math.min(0.5, 6 / struct.fields.size));
  for (const field of struct.fields.values()) {
    if (field.name === 'managedFields' || field.name === 'creationTimestamp') continue;
    if (depth <= 7 && random.chance(optional)) result[field.name] = value(random, field, field.type, depth);
  }
  return result;
}

/** A random object of a built-in kind. */
export function randomObject(random: Random, apiVersion: string, kind: string): JsonObject {
  const object = structValue(random, structForKind(apiVersion, kind)!, 0);
  return { ...object, apiVersion, kind, metadata: { ...(object.metadata as JsonObject), name: 'test' } };
}

/** A copy of an object with some fields changed, added or removed. */
export function mutate(random: Random, object: JsonObject, other: JsonObject): JsonObject {
  const change = (a: unknown, b: unknown): unknown => {
    if (Array.isArray(a) && Array.isArray(b)) {
      const merged = a.map((item, i) =>
        random.chance(0.3) && i in b && sameKey(item, b[i]) ? change(item, b[i]) : item,
      );
      if (random.chance(0.2)) merged.pop();
      if (random.chance(0.1)) merged.reverse();
      return merged;
    }
    if (typeof a === 'object' && a !== null && !Array.isArray(a)) {
      const result: JsonObject = {};
      const right = (typeof b === 'object' && b !== null && !Array.isArray(b) ? b : {}) as JsonObject;
      for (const key of Object.keys(a)) {
        if (random.chance(0.08)) continue;
        result[key] = random.chance(0.4)
          ? change((a as JsonObject)[key], right[key])
          : (a as JsonObject)[key];
      }
      for (const key of Object.keys(right))
        if (!(key in result) && random.chance(0.15)) result[key] = right[key];
      return result;
    }
    return b !== undefined && typeof a === typeof b && random.chance(0.5) ? b : a;
  };
  const { apiVersion, kind } = object;
  return { ...(change(object, other) as JsonObject), apiVersion, kind };
}

function sameKey(a: unknown, b: unknown): boolean {
  return [
    'name',
    'port',
    'containerPort',
    'mountPath',
    'ip',
    'type',
    'uid',
    'key',
    'devicePath',
    'topologyKey',
  ].every((key) => (a as JsonObject | null)?.[key] === (b as JsonObject | null)?.[key]);
}
