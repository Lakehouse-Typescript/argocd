/** Turns flags into the source of an application. */
import type {
  ApplicationSource,
  ApplicationSourceDirectory,
  ApplicationSourceHelm,
  ApplicationSourceKustomize,
  JsonnetVar,
  SourceHydrator,
} from '../../../api/types.ts';
import { errorMessage } from '../../../errors.ts';
import { isObject } from '../../../json/index.ts';
import { parseYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import { FatalError } from '../../exit.ts';
import { parseLabels, replaceOrAdd, splitPair } from '../../labels.ts';
import { readFileOrUrl } from '../../remote-file.ts';
import { type AppOptions, appFlags } from './flags.ts';

type Change<N extends keyof AppOptions> = (source: ApplicationSource, value: AppOptions[N]) => void;

/** True for a value that Go would leave out of the JSON. */
const isEmpty = (value: unknown): boolean =>
  !value ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && Object.keys(value).length === 0);

const parts = (text: string, form: string): [string, string] => {
  const [name, value] = splitPair(text);
  if (value === undefined) throw new FatalError(`expected ${form} but received: ${text}`);
  return [name, value];
};

/** Changes the settings of Helm. They go away when nothing is left in them. */
function changeHelm(source: ApplicationSource, change: Partial<ApplicationSourceHelm>): void {
  const helm = { ...source.helm, ...withoutEmptyValues(change) };
  if (Object.values(helm).every(isEmpty)) delete source.helm;
  else source.helm = helm;
}

/** A flag cannot take a setting away, because an empty value counts as not given. */
const withoutEmptyValues = <T extends object>(change: T): Partial<T> =>
  Object.fromEntries(Object.entries(change).filter(([, value]) => !isEmpty(value))) as Partial<T>;

const helm =
  <T>(field: keyof ApplicationSourceHelm) =>
  (source: ApplicationSource, value: T): void =>
    changeHelm(source, { [field]: value });

/** Commas separate values for Helm, unless there is a backslash before them. */
const escapeCommas = (value: string): string => value.replace(/([^\\]),/gs, '$1\\,');

const helmParameters =
  (forceString: boolean) =>
  (source: ApplicationSource, texts: readonly string[]): void =>
    addHelmParameters(source, texts, forceString);

/** Adds parameters `name=value`, or changes those with the same name. */
export function addHelmParameters(
  source: ApplicationSource,
  texts: readonly string[],
  forceString = false,
): void {
  let parameters = source.helm?.parameters ?? [];
  for (const text of texts) {
    const [name, value] = parts(text, 'helm parameter of the form param=value');
    const parameter = { name, value: escapeCommas(value), ...(forceString && { forceString }) };
    parameters = replaceOrAdd(parameters, parameter, (other) => other.name === name);
  }
  changeHelm(source, { parameters });
}

function addHelmFiles(source: ApplicationSource, texts: readonly string[]): void {
  let fileParameters = source.helm?.fileParameters ?? [];
  for (const text of texts) {
    const [name, path] = parts(text, 'helm file parameter of the form param=path');
    const parameter = { name, path: escapeCommas(path) };
    fileParameters = replaceOrAdd(fileParameters, parameter, (other) => other.name === name);
  }
  changeHelm(source, { fileParameters });
}

/** Sets the values of Helm from a YAML text. */
export function setHelmValues(source: ApplicationSource, text: string): void {
  let values: unknown;
  try {
    values = parseYaml(text);
  } catch (error) {
    throw new FatalError(`failed converting yaml to json: ${errorMessage(error)}`);
  }
  if (typeof values !== 'string' && !isObject(values)) throw new FatalError(`invalid type ${goType(values)}`);
  const { values: _old, ...rest } = source.helm ?? {};
  // Go also takes a plain text here.
  source.helm = Object.assign(rest, { valuesObject: values });
}

function goType(value: unknown): string {
  if (value === null || value === undefined) return '%!q(<nil>)';
  if (Array.isArray(value)) return '"[]interface {}"';
  return typeof value === 'boolean' ? '"bool"' : '"float64"';
}

function changeKustomize(source: ApplicationSource, change: Partial<ApplicationSourceKustomize>): void {
  const kustomize = { ...source.kustomize, ...withoutEmptyValues(change) };
  if (Object.entries(kustomize).every(([name, value]) => MODIFIERS.has(name) || isEmpty(value)))
    delete source.kustomize;
  else source.kustomize = kustomize;
}

/** Settings that mean nothing without others. */
const MODIFIERS = new Set([
  'commonAnnotationsEnvsubst',
  'forceCommonAnnotations',
  'forceCommonLabels',
  'labelIncludeTemplates',
  'labelWithoutSelector',
]);

const kustomize =
  <T>(field: keyof ApplicationSourceKustomize) =>
  (source: ApplicationSource, value: T): void =>
    changeKustomize(source, { [field]: value });

/** True when two images have the same name, whatever tag, digest or replacement they have. */
export function sameImage(image: string, other: string): boolean {
  const delimiter = ['=', ':', '@'].find((text) => other.includes(text)) ?? ':';
  return image.split(delimiter, 1)[0] === other.split(delimiter, 1)[0];
}

function addImages(source: ApplicationSource, added: readonly string[]): void {
  let images = source.kustomize?.images ?? [];
  for (const image of added) images = replaceOrAdd(images, image, (other) => sameImage(other, image));
  changeKustomize(source, { images });
}

function addReplicas(source: ApplicationSource, texts: readonly string[]): void {
  let replicas = source.kustomize?.replicas ?? [];
  for (const text of texts) {
    const [name, value] = splitPair(text);
    if (value === undefined)
      throw new FatalError(`expected parameter of the form: name=count. Received: ${text}`);
    if (!/^[+-]?\d+$/.test(value))
      throw new FatalError(`expected integer value for count. Received: ${value}`);
    const replica = { name, count: Number(value) };
    replicas = replaceOrAdd(replicas, replica, (other) => other.name === name);
  }
  changeKustomize(source, { replicas });
}

function changeDirectory(source: ApplicationSource, change: Partial<ApplicationSourceDirectory>): void {
  source.directory = { ...source.directory, ...change };
}

const directory =
  <T>(field: keyof ApplicationSourceDirectory) =>
  (source: ApplicationSource, value: T): void =>
    changeDirectory(source, { [field]: value });

const jsonnetVariables =
  (field: 'tlas' | 'extVars', code: boolean) =>
  (source: ApplicationSource, texts: readonly string[]): void => {
    const added = texts.map((text): JsonnetVar => {
      const [name, value = ''] = splitPair(text);
      return { name, value, ...(code && { code }) };
    });
    const jsonnet = source.directory?.jsonnet ?? {};
    changeDirectory(source, { jsonnet: { ...jsonnet, [field]: [...(jsonnet[field] ?? []), ...added] } });
  };

function addJsonnetLibraries(source: ApplicationSource, added: readonly string[]): void {
  const jsonnet = source.directory?.jsonnet ?? {};
  changeDirectory(source, { jsonnet: { ...jsonnet, libs: [...(jsonnet.libs ?? []), ...added] } });
}

function addPluginVariables(source: ApplicationSource, texts: readonly string[]): void {
  let env = source.plugin?.env ?? [];
  for (const text of texts) {
    const [name, value] = splitPair(text);
    if (value === undefined)
      throw new FatalError(`expected env entry of the form: param=value but received: ${text}`);
    env = replaceOrAdd(env, { name, value }, (other) => other.name === name);
  }
  source.plugin = { ...source.plugin, env };
}

/** What every flag does. Flags that are not here do not belong to the source. */
const CHANGES: { readonly [N in keyof AppOptions]?: Change<N> } = {
  repo: (source, value) => {
    source.repoURL = value;
  },
  path: (source, value) => {
    source.path = value;
  },
  'helm-chart': (source, value) => {
    source.chart = value;
  },
  revision: (source, value) => {
    source.targetRevision = value;
  },
  'tag-prefix': (source, value) => {
    source.tagPrefix = value;
  },
  ref: (source, value) => {
    source.ref = value;
  },
  'source-name': (source, value) => {
    source.name = value;
  },
  values: helm('valueFiles'),
  'ignore-missing-value-files': helm('ignoreMissingValueFiles'),
  'release-name': helm('releaseName'),
  'helm-version': helm('version'),
  'helm-pass-credentials': helm('passCredentials'),
  'helm-set': helmParameters(false),
  'helm-set-string': helmParameters(true),
  'helm-set-file': addHelmFiles,
  'helm-skip-crds': helm('skipCrds'),
  'helm-skip-schema-validation': helm('skipSchemaValidation'),
  'helm-skip-tests': helm('skipTests'),
  'helm-namespace': helm('namespace'),
  'helm-kube-version': helm('kubeVersion'),
  'helm-api-versions': helm('apiVersions'),
  'directory-recurse': directory('recurse'),
  'directory-disable-extension-filter': directory('disableExtensionFilter'),
  'directory-exclude': directory('exclude'),
  'directory-include': directory('include'),
  'config-management-plugin': (source, name) => {
    source.plugin = { name };
  },
  'plugin-env': addPluginVariables,
  nameprefix: kustomize('namePrefix'),
  namesuffix: kustomize('nameSuffix'),
  'kustomize-image': addImages,
  'kustomize-replica': addReplicas,
  'kustomize-version': kustomize('version'),
  'kustomize-namespace': kustomize('namespace'),
  'kustomize-kube-version': kustomize('kubeVersion'),
  'kustomize-api-versions': kustomize('apiVersions'),
  'kustomize-common-label': (source, texts) => changeKustomize(source, { commonLabels: parseLabels(texts) }),
  'kustomize-common-annotation': (source, texts) =>
    changeKustomize(source, { commonAnnotations: parseLabels(texts) }),
  'kustomize-label-without-selector': kustomize('labelWithoutSelector'),
  'kustomize-label-include-templates': kustomize('labelIncludeTemplates'),
  'kustomize-force-common-label': kustomize('forceCommonLabels'),
  'kustomize-force-common-annotation': kustomize('forceCommonAnnotations'),
  'ignore-missing-components': kustomize('ignoreMissingComponents'),
  'jsonnet-tla-str': jsonnetVariables('tlas', false),
  'jsonnet-tla-code': jsonnetVariables('tlas', true),
  'jsonnet-ext-var-str': jsonnetVariables('extVars', false),
  'jsonnet-ext-var-code': jsonnetVariables('extVars', true),
  'jsonnet-libs': addJsonnetLibraries,
};

/** The names of the flags that are on the command line, sorted. */
export const givenFlags = (cli: Cli): string[] =>
  cli.flags
    .list()
    .filter(({ isSet }) => isSet)
    .map(({ name }) => name);

/** Changes a source as the flags on the command line say. */
export async function applySourceFlags(cli: Cli, source: ApplicationSource): Promise<void> {
  const options = cli.valuesOf(appFlags);
  const given = givenFlags(cli);
  const apply = <N extends keyof AppOptions>(name: N): void => CHANGES[name]?.(source, options[name]);
  for (const name of Object.keys(CHANGES).sort() as (keyof typeof CHANGES)[])
    if (given.includes(name)) apply(name);
  if (given.includes('values-literal-file'))
    setHelmValues(source, await readFileOrUrl(cli, options['values-literal-file']));
}

/** Changes the hydrator as the flags say. `undefined` when none of them is about it. */
export function hydratorFromFlags(cli: Cli, current: SourceHydrator | undefined): SourceHydrator | undefined {
  const names = ['dry-source-repo', 'dry-source-path', 'dry-source-revision'] as const;
  const syncNames = ['sync-source-branch', 'sync-source-path', 'hydrate-to-branch'] as const;
  if (![...names, ...syncNames].some((name) => cli.isSet(name))) return undefined;
  const options = cli.valuesOf(appFlags);
  const value = <N extends keyof AppOptions>(name: N, field: string) =>
    cli.isSet(name) ? { [field]: options[name] } : {};
  const { hydrateTo, ...hydrator } = current ?? {
    drySource: { repoURL: '', path: '', targetRevision: '' },
    syncSource: { path: '', targetBranch: '' },
  };
  const branch = cli.isSet('hydrate-to-branch') ? options['hydrate-to-branch'] : hydrateTo?.targetBranch;
  return {
    drySource: {
      ...hydrator.drySource,
      ...value('dry-source-repo', 'repoURL'),
      ...value('dry-source-path', 'path'),
      ...value('dry-source-revision', 'targetRevision'),
    },
    syncSource: {
      ...hydrator.syncSource,
      ...value('sync-source-branch', 'targetBranch'),
      ...value('sync-source-path', 'path'),
    },
    ...(branch && { hydrateTo: { targetBranch: branch } }),
  };
}
