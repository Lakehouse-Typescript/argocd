/** The text of an application source as Go prints the struct, which is part of an error message for users. */
import type { ApplicationSource } from '../api/types.ts';
import { getArray, getObject, own, sortedKeys } from '../json/index.ts';
import { stringifyYaml } from '../yaml/index.ts';

type Formatter = (value: unknown) => string;

/** Fields in the order of the protobuf definition: the printed name, the JSON name and how to print the value. */
type Shape = readonly (readonly [label: string, key: string, format: Formatter])[];

const text: Formatter = (value) => (value === undefined || value === null ? '' : String(value));
const flag: Formatter = (value) => String(value === true);
const words: Formatter = (value) => `[${getArray(value).join(' ')}]`;

const map =
  (type: string): Formatter =>
  (value) => {
    const entries = sortedKeys(getObject(value) ?? {}).map((key) => `${key}: ${String(own(value, key))},`);
    return `map[string]${type}{${entries.join('')}}`;
  };

const struct =
  (name: string, shape: Shape): Formatter =>
  (value) =>
    `${name}{${shape.map(([label, key, format]) => `${label}:${format(key === '' ? value : own(value, key))},`).join('')}}`;

const list = (type: string, item: Formatter): Formatter => {
  return (value) =>
    `[]${type}{${getArray(value)
      .map((entry) => `${item(entry)},`)
      .join('')}}`;
};

const pointer =
  (item: Formatter): Formatter =>
  (value) =>
    value === undefined || value === null ? 'nil' : `&${item(value)}`;

const stringPointer: Formatter = (value) => (typeof value === 'string' ? `*${value}` : 'nil');
const rawObject: Formatter = (value) => `runtime.RawExtension{${stringifyYaml(value).trimEnd()}}`;
const count: Formatter = (value) => (typeof value === 'string' ? `{1 0 ${value}}` : `{0 ${text(value)} }`);

const HELM: Shape = [
  ['ValueFiles', 'valueFiles', words],
  [
    'Parameters',
    'parameters',
    list(
      'HelmParameter',
      struct('HelmParameter', [
        ['Name', 'name', text],
        ['Value', 'value', text],
        ['ForceString', 'forceString', flag],
      ]),
    ),
  ],
  ['ReleaseName', 'releaseName', text],
  ['Values', 'values', text],
  [
    'FileParameters',
    'fileParameters',
    list(
      'HelmFileParameter',
      struct('HelmFileParameter', [
        ['Name', 'name', text],
        ['Path', 'path', text],
      ]),
    ),
  ],
  ['Version', 'version', text],
  ['PassCredentials', 'passCredentials', flag],
  ['IgnoreMissingValueFiles', 'ignoreMissingValueFiles', flag],
  ['SkipCrds', 'skipCrds', flag],
  ['ValuesObject', 'valuesObject', pointer(rawObject)],
  ['Namespace', 'namespace', text],
  ['KubeVersion', 'kubeVersion', text],
  ['APIVersions', 'apiVersions', words],
  ['SkipTests', 'skipTests', flag],
  ['SkipSchemaValidation', 'skipSchemaValidation', flag],
];

const PATCH_TARGET = struct('KustomizeSelector', [
  [
    'KustomizeResId',
    '',
    struct('KustomizeResId', [
      [
        'KustomizeGvk',
        '',
        struct('KustomizeGvk', [
          ['Group', 'group', text],
          ['Version', 'version', text],
          ['Kind', 'kind', text],
        ]),
      ],
      ['Name', 'name', text],
      ['Namespace', 'namespace', text],
    ]),
  ],
  ['AnnotationSelector', 'annotationSelector', text],
  ['LabelSelector', 'labelSelector', text],
]);

const KUSTOMIZE: Shape = [
  ['NamePrefix', 'namePrefix', text],
  ['NameSuffix', 'nameSuffix', text],
  ['Images', 'images', words],
  ['CommonLabels', 'commonLabels', map('string')],
  ['Version', 'version', text],
  ['CommonAnnotations', 'commonAnnotations', map('string')],
  ['ForceCommonLabels', 'forceCommonLabels', flag],
  ['ForceCommonAnnotations', 'forceCommonAnnotations', flag],
  ['Namespace', 'namespace', text],
  ['CommonAnnotationsEnvsubst', 'commonAnnotationsEnvsubst', flag],
  [
    'Replicas',
    'replicas',
    list(
      'KustomizeReplica',
      struct('KustomizeReplica', [
        ['Name', 'name', text],
        ['Count', 'count', count],
      ]),
    ),
  ],
  [
    'Patches',
    'patches',
    list(
      'KustomizePatch',
      struct('KustomizePatch', [
        ['Path', 'path', text],
        ['Patch', 'patch', text],
        ['Target', 'target', pointer(PATCH_TARGET)],
        ['Options', 'options', map('bool')],
      ]),
    ),
  ],
  ['Components', 'components', words],
  ['LabelWithoutSelector', 'labelWithoutSelector', flag],
  ['KubeVersion', 'kubeVersion', text],
  ['APIVersions', 'apiVersions', words],
  ['IgnoreMissingComponents', 'ignoreMissingComponents', flag],
  ['LabelIncludeTemplates', 'labelIncludeTemplates', flag],
];

const JSONNET_VARIABLES = list(
  'JsonnetVar',
  struct('JsonnetVar', [
    ['Name', 'name', text],
    ['Value', 'value', text],
    ['Code', 'code', flag],
  ]),
);

const DIRECTORY: Shape = [
  ['Recurse', 'recurse', flag],
  [
    'Jsonnet',
    'jsonnet',
    struct('ApplicationSourceJsonnet', [
      ['ExtVars', 'extVars', JSONNET_VARIABLES],
      ['TLAs', 'tlas', JSONNET_VARIABLES],
      ['Libs', 'libs', words],
    ]),
  ],
  ['Exclude', 'exclude', text],
  ['Include', 'include', text],
  ['DisableExtensionFilter', 'disableExtensionFilter', flag],
];

const PLUGIN: Shape = [
  ['Name', 'name', text],
  [
    'Env',
    'env',
    list(
      '*EnvEntry',
      pointer(
        struct('EnvEntry', [
          ['Name', 'name', text],
          ['Value', 'value', text],
        ]),
      ),
    ),
  ],
  [
    'Parameters',
    'parameters',
    list(
      'ApplicationSourcePluginParameter',
      struct('ApplicationSourcePluginParameter', [
        ['Name', 'name', text],
        ['OptionalMap', 'map', pointer((value) => `OptionalMap{Map:${map('string')(value)},}`)],
        ['OptionalArray', 'array', pointer((value) => `OptionalArray{Array:${words(value)},}`)],
        ['String_', 'string', stringPointer],
      ]),
    ),
  ],
];

/** Go's `%s` of an `ApplicationSource`. */
export function sourceText(source: ApplicationSource): string {
  const fields = [
    text(source.repoURL),
    text(source.path),
    text(source.targetRevision),
    pointer(struct('ApplicationSourceHelm', HELM))(source.helm),
    pointer(struct('ApplicationSourceKustomize', KUSTOMIZE))(source.kustomize),
    pointer(struct('ApplicationSourceDirectory', DIRECTORY))(source.directory),
    pointer(struct('ApplicationSourcePlugin', PLUGIN))(source.plugin),
    text(source.chart),
    text(source.ref),
    text(source.name),
    text(source.tagPrefix),
  ];
  return `{${fields.join(' ')}}`;
}
