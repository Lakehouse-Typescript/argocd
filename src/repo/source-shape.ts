/** Reads an application source from untrusted JSON the way Go's `encoding/json` decodes into the original's structs. */
import type { ApplicationSource } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { isObject, own, setOwn, sortedKeys } from '../json/index.ts';

/** `type` is the Go type, for error messages. */
type Shape =
  | { kind: 'string' | 'bool' | 'count' | 'any'; type: string }
  | { kind: 'list'; type: string; items: Shape }
  | { kind: 'map'; type: string; items: Shape }
  | { kind: 'struct'; type: string; fields: ReadonlyMap<string, Shape> };

const text: Shape = { kind: 'string', type: 'string' };
const flag: Shape = { kind: 'bool', type: 'bool' };
const any: Shape = { kind: 'any', type: 'any' };
const goName = (name: string): string => `v1alpha1.${name}`;
const list = (items: Shape, type = `[]${items.type}`): Shape => ({ kind: 'list', type, items });
const map = (items: Shape): Shape => ({ kind: 'map', type: `map[string]${items.type}`, items });
const struct = (name: string, fields: Record<string, Shape>): Shape => ({
  kind: 'struct',
  type: goName(name),
  fields: new Map(Object.entries(fields)),
});

const jsonnetVariables = list(struct('JsonnetVar', { name: text, value: text, code: flag }));

const SOURCE = struct('ApplicationSource', {
  repoURL: text,
  path: text,
  targetRevision: text,
  chart: text,
  ref: text,
  name: text,
  tagPrefix: text,
  helm: struct('ApplicationSourceHelm', {
    valueFiles: list(text),
    parameters: list(struct('HelmParameter', { name: text, value: text, forceString: flag })),
    releaseName: text,
    values: text,
    fileParameters: list(struct('HelmFileParameter', { name: text, path: text })),
    version: text,
    passCredentials: flag,
    ignoreMissingValueFiles: flag,
    skipCrds: flag,
    valuesObject: any,
    namespace: text,
    kubeVersion: text,
    apiVersions: list(text),
    skipTests: flag,
    skipSchemaValidation: flag,
  }),
  kustomize: struct('ApplicationSourceKustomize', {
    namePrefix: text,
    nameSuffix: text,
    images: list(text, goName('KustomizeImages')),
    commonLabels: map(text),
    version: text,
    commonAnnotations: map(text),
    forceCommonLabels: flag,
    forceCommonAnnotations: flag,
    namespace: text,
    commonAnnotationsEnvsubst: flag,
    replicas: list(
      struct('KustomizeReplica', { name: text, count: { kind: 'count', type: 'int32' } }),
      goName('KustomizeReplicas'),
    ),
    patches: list(
      struct('KustomizePatch', {
        path: text,
        patch: text,
        target: struct('KustomizeSelector', {
          group: text,
          version: text,
          kind: text,
          name: text,
          namespace: text,
          annotationSelector: text,
          labelSelector: text,
        }),
        options: map(flag),
      }),
      goName('KustomizePatches'),
    ),
    components: list(text),
    ignoreMissingComponents: flag,
    labelWithoutSelector: flag,
    kubeVersion: text,
    apiVersions: list(text),
    labelIncludeTemplates: flag,
  }),
  directory: struct('ApplicationSourceDirectory', {
    recurse: flag,
    jsonnet: struct('ApplicationSourceJsonnet', {
      extVars: jsonnetVariables,
      tlas: jsonnetVariables,
      libs: list(text),
    }),
    exclude: text,
    include: text,
    disableExtensionFilter: flag,
  }),
  plugin: struct('ApplicationSourcePlugin', {
    name: text,
    env: list(struct('EnvEntry', { name: text, value: text }), goName('Env')),
    parameters: list(
      struct('ApplicationSourcePluginParameter', {
        name: text,
        string: text,
        map: map(text),
        array: list(text),
      }),
      goName('ApplicationSourcePluginParameters'),
    ),
  }),
});

/**
 * Decodes JSON into a source that may have values already. As in Go, what the JSON does not mention keeps its value,
 * even inside of maps and list items. Unknown fields are dropped; a value of the wrong type is an error.
 */
export function decodeSource(value: unknown, existing: ApplicationSource): ApplicationSource {
  const source = decode(SOURCE, value, existing, []);
  return isObject(source) ? { ...existing, ...source } : existing;
}

function decode(shape: Shape, value: unknown, existing: unknown, path: readonly string[]): unknown {
  if (value === null || value === undefined) return existing;
  const mismatch = (): ArgoError => {
    const where = path.length === 0 ? 'value' : `struct field ApplicationSource.${path.join('.')}`;
    return new ArgoError(
      'INVALID_ARGUMENT',
      `json: cannot unmarshal ${jsonType(value)} into Go ${where} of type ${shape.type}`,
    );
  };
  switch (shape.kind) {
    case 'any':
      return value;
    case 'string':
      if (typeof value !== 'string') throw mismatch();
      return value;
    case 'bool':
      if (typeof value !== 'boolean') throw mismatch();
      return value;
    case 'count':
      if (typeof value !== 'string' && !Number.isInteger(value)) throw mismatch();
      return value;
    case 'list': {
      if (!Array.isArray(value)) throw mismatch();
      const before = Array.isArray(existing) ? existing : [];
      return value.map((item, index) => decode(shape.items, item, before[index], [...path, String(index)]));
    }
    case 'map':
    case 'struct': {
      if (!isObject(value)) throw mismatch();
      const result = isObject(existing) ? { ...existing } : {};
      for (const key of sortedKeys(value)) {
        const item = shape.kind === 'map' ? shape.items : shape.fields.get(key);
        // The values of maps start empty, unlike fields.
        const before = shape.kind === 'map' ? undefined : own(result, key);
        if (item) setOwn(result, key, decode(item, own(value, key), before, [...path, key]));
      }
      return result;
    }
  }
}

function jsonType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'bigint' ? 'number' : typeof value;
}
