/** Objects of Argo CD that the user has written as YAML or JSON. */
import type {
  Application,
  ApplicationSet,
  ApplicationSpec,
  AppProject,
  AppProjectSpec,
} from '../api/types.ts';
import { wrapError } from '../errors.ts';
import { stringifyJson } from '../json/index.ts';
import { fromJson, messageType } from '../rpc/index.ts';
import { parseYaml } from '../yaml/index.ts';

interface Manifests {
  'v1alpha1.Application': Application;
  'v1alpha1.ApplicationSet': ApplicationSet;
  'v1alpha1.ApplicationSpec': ApplicationSpec;
  'v1alpha1.AppProject': AppProject;
  'v1alpha1.AppProjectSpec': AppProjectSpec;
}

/** Fields that the types need and a manifest may lack. */
const REQUIRED: { readonly [N in keyof Manifests]: () => object } = {
  'v1alpha1.Application': () => ({ metadata: {}, spec: { destination: {}, project: '' } }),
  'v1alpha1.ApplicationSet': () => ({ metadata: {}, spec: { generators: [], template: {} } }),
  'v1alpha1.ApplicationSpec': () => ({ destination: {}, project: '' }),
  'v1alpha1.AppProject': () => ({ metadata: {}, spec: {} }),
  'v1alpha1.AppProjectSpec': () => ({}),
};

/** Reads one object. Fields that are not known are left out. Throws the errors of Go. */
export function parseManifest<N extends keyof Manifests>(type: N, text: string): Manifests[N] {
  const value = fromJson(messageType(type), stringifyJson(parseYaml(text)));
  const defaults: Record<string, unknown> = { ...REQUIRED[type]() };
  const spec = { ...Object(defaults['spec']), ...Object(value['spec']) };
  return { ...defaults, ...value, ...('spec' in defaults && { spec }) } as Manifests[N];
}

/** Reads a part of an object that the user has changed in an editor. */
export function parseEdited<N extends 'v1alpha1.ApplicationSpec' | 'v1alpha1.AppProjectSpec'>(
  type: N,
  text: string,
): Manifests[N] {
  let json: string;
  try {
    json = stringifyJson(parseYaml(text));
  } catch (error) {
    throw wrapError('error converting YAML to JSON', error);
  }
  try {
    return parseManifest(type, json);
  } catch (error) {
    throw wrapError('error unmarshaling input into application spec', error);
  }
}

/** The files that a shell offers for a flag with a manifest. */
export const MANIFEST_EXTENSIONS = ['json', 'yaml', 'yml'];
