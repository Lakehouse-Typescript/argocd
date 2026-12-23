/** Builds kustomizations with the `kustomize` command, after applying the overrides of the application. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type {
  ApplicationSource,
  ApplicationSourceKustomize,
  Env,
  KustomizeOptions,
  KustomizeReplica,
  Repository,
} from '../api/types.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { certificateBundleFor } from '../git/certs.ts';
import { type CredentialContext, gitCredentials, proxyOf } from '../git/creds.ts';
import type { Environment } from '../git/env.ts';
import { type CommandOptions, runCommand } from '../git/exec.ts';
import { withProxyEnv } from '../git/proxy.ts';
import { isHttpsUrl } from '../git/url.ts';
import { compareStrings, isObject, type JsonObject, own } from '../json/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { compareVersions, parseVersion, tryParseVersion, type Version } from '../semver/index.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';
import { environmentEntries, environmentRecord, substitute } from './environment.ts';
import { resolveInside } from './files.ts';
import { readManifests } from './manifests.ts';
import { commandLine, rejectOptions, withToolWrappers } from './tools.ts';

/** Names a kustomization file can have, in the order they are looked for. */
export const KUSTOMIZATION_NAMES: readonly string[] = [
  'kustomization.yaml',
  'kustomization.yml',
  'Kustomization',
];

/** What to build, and with which settings. */
export interface KustomizeRequest {
  appPath: string;
  /** Root of the repository. */
  root: string;
  repo: Repository;
  options: ApplicationSourceKustomize | undefined;
  /** Command or path of the tool, from {@link kustomizeBinary}. */
  binary: string;
  /** Extra arguments for `kustomize build` from the settings. */
  buildOptions: string;
  /** Build environment, for variables in overrides and for the tool. */
  env: Env;
  kubeVersion: string;
  apiVersions: readonly string[];
  /** For remote bases on the server of the repository. */
  credentials: CredentialContext;
  logger: Logger;
  signal?: AbortSignal | undefined;
}

/** The result of a build. */
export interface KustomizeResult {
  objects: JsonObject[];
  /** The commands that were run, for users to repeat. */
  commands: string[];
}

/** The command for the version of kustomize that a source asks for. */
export function kustomizeBinary(
  options: KustomizeOptions | undefined,
  source: ApplicationSource,
  logger: Logger,
): string {
  if (!options) return DEFAULT_BINARY;
  if (options.BinaryPath) {
    logger.warn('kustomizeOptions.binaryPath is deprecated, use KustomizeOptions.versions instead');
    return options.BinaryPath;
  }
  const version = source.kustomize?.version;
  if (!version) return DEFAULT_BINARY;
  const known = options.Versions?.find(({ Name }) => Name === version);
  if (!known) throw new ArgoError('INVALID_ARGUMENT', `kustomize version ${version} is not registered`);
  return known.Path || DEFAULT_BINARY;
}

const DEFAULT_BINARY = 'kustomize';

/** Applies the overrides to the kustomization file, and builds it. Changes files in the repository. */
export async function buildKustomization(request: KustomizeRequest): Promise<KustomizeResult> {
  const { appPath, root, repo, credentials, logger, signal } = request;
  const credentialEnv = await gitCredentials(repo, credentials).environment(signal);
  try {
    const url = repo.repo ?? '';
    const bundle = isHttpsUrl(url) ? await certificateBundleFor(url, credentials.trust) : '';
    const env: Environment = {
      ...process.env,
      ...environmentRecord(environmentEntries(request.env)),
      ...credentialEnv.variables,
      ...(bundle === '' ? {} : { GIT_SSL_CAINFO: bundle }),
    };
    const commands: string[] = [];
    const run = (args: readonly string[], options: CommandOptions): Promise<string> => {
      commands.push(commandLine(request.binary, args));
      return runCommand(request.binary, args, {
        errorCode: 'MANIFEST_GENERATION_FAILED',
        logger,
        signal,
        ...options,
      });
    };
    if (request.options) await applyOverrides(request, request.options, env, run, commands);
    const args = ['build', appPath, ...(await buildArguments(request))];
    const output = await withToolWrappers(withProxyEnv(env, proxyOf(repo)), (toolEnv) =>
      run(args, { cwd: root, env: toolEnv }),
    );
    return {
      objects: readManifests(output),
      commands: commands.map((command) => command.replaceAll(root, '.')),
    };
  } finally {
    await credentialEnv.close();
  }
}

type Run = (args: readonly string[], options: CommandOptions) => Promise<string>;

async function applyOverrides(
  request: KustomizeRequest,
  options: ApplicationSourceKustomize,
  env: Environment,
  run: Run,
  commands: string[],
): Promise<void> {
  const { appPath } = request;
  const edit = async (what: string, args: readonly string[], values: readonly string[]): Promise<void> => {
    rejectOptions(values, what);
    await run(['edit', ...args, ...values], { cwd: appPath });
  };
  if (options.namePrefix)
    await run(['edit', 'set', 'nameprefix', '--', options.namePrefix], { cwd: appPath });
  if (options.nameSuffix)
    await run(['edit', 'set', 'namesuffix', '--', options.nameSuffix], { cwd: appPath });
  if (options.images?.length) {
    const images = options.images.map((image) => substitute(image, request.env));
    await edit('kustomize image', ['set', 'image'], images);
  }
  if (options.replicas?.length) {
    await edit('kustomize replica', ['set', 'replicas'], options.replicas.map(replicaArgument));
  }
  if (hasEntries(options.commonLabels)) {
    const flags = [
      ...(options.forceCommonLabels ? ['--force'] : []),
      ...(options.labelWithoutSelector ? ['--without-selector'] : []),
      ...(options.labelIncludeTemplates ? ['--include-templates'] : []),
    ];
    const labels = await entryArguments(options.commonLabels, request, true);
    await edit('kustomize label', ['add', 'label', ...flags], labels);
  }
  if (hasEntries(options.commonAnnotations)) {
    const flags = options.forceCommonAnnotations ? ['--force'] : [];
    const isSubstituted = options.commonAnnotationsEnvsubst === true;
    const annotations = await entryArguments(options.commonAnnotations, request, isSubstituted);
    await edit('kustomize annotation', ['add', 'annotation', ...flags], annotations);
  }
  if (options.namespace) await run(['edit', 'set', 'namespace', '--', options.namespace], { cwd: appPath });
  if (options.patches?.length) {
    await addPatches(appPath, options.patches);
    commands.push(PATCHES_COMMENT);
  }
  if (options.components?.length) {
    const version = await kustomizeVersion(request.binary, request.logger);
    if (isOlderThan(version, 'v3.7.0')) {
      throw new ArgoError('FAILED_PRECONDITION', 'kustomize components require kustomize v3.7.0 and above');
    }
    const components = options.ignoreMissingComponents
      ? await existingComponents(options.components, request)
      : options.components;
    rejectOptions(components, 'kustomize component');
    if (components.length > 0) await run(['edit', 'add', 'component', ...components], { cwd: appPath, env });
  }
}

const PATCHES_COMMENT =
  '# kustomization.yaml updated with patches. There is no `kustomize edit` command for adding patches. In order to generate the manifests in your local environment, you will need to copy the patches into kustomization.yaml manually.';

const hasEntries = (entries: Record<string, string> | undefined): entries is Record<string, string> =>
  entries !== undefined && Object.keys(entries).length > 0;

function replicaArgument({ name, count }: KustomizeReplica): string {
  if (typeof count === 'string' && !/^[-+]?[0-9]+$/.test(count)) {
    throw new ArgoError('INVALID_ARGUMENT', `expected integer value for count. Received: ${count}`);
  }
  return `${name}=${BigInt(count)}`;
}

/** Labels or annotations as `name:value`. Old versions of kustomize take all of them in one argument. */
async function entryArguments(
  entries: Record<string, string>,
  { env, binary, logger }: KustomizeRequest,
  isSubstituted: boolean,
): Promise<string[]> {
  const args = Object.entries(entries)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([name, value]) => `${name}:${isSubstituted ? substitute(value, env) : value}`);
  return isOlderThan(await kustomizeVersion(binary, logger), 'v3.8.5') ? [args.join(',')] : args;
}

async function addPatches(appPath: string, patches: readonly object[]): Promise<void> {
  const fail = (problem: string): ArgoError => new ArgoError('MANIFEST_GENERATION_FAILED', problem);
  const path = await kustomizationFile(appPath);
  if (path === undefined) throw fail('kustomization file not found in the path');
  let kustomization: unknown;
  try {
    kustomization = parseYaml(await readFile(path, 'utf8'));
  } catch (error) {
    const step = error instanceof ArgoError ? 'unmarshal' : 'load';
    throw fail(`failed to ${step} kustomization.yaml: ${errorMessage(error)}`);
  }
  if (!isObject(kustomization)) {
    throw fail('expected kustomization.yaml to be type map[string]any, but got map[string]interface {}');
  }
  const existing = Object.hasOwn(kustomization, 'patches') ? own(kustomization, 'patches') : [];
  if (!Array.isArray(existing)) {
    throw fail(`expected 'patches' field in kustomization.yaml to be []any, but got ${goTypeOf(existing)}`);
  }
  const { mode } = await stat(path);
  const updated = { ...kustomization, patches: [...existing, ...patches] };
  await writeFile(path, stringifyYaml(updated), { mode });
}

/** Name of the type that Go uses for a decoded YAML value. */
function goTypeOf(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (isObject(value)) return 'map[string]interface {}';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'string' ? 'string' : 'float64';
}

/** The kustomization file in a directory; `undefined` when there is none. */
export async function kustomizationFile(directory: string): Promise<string | undefined> {
  for (const name of KUSTOMIZATION_NAMES) {
    const path = join(directory, name);
    if (await stat(path).catch(() => undefined)) return path;
  }
  return undefined;
}

/** The components whose directory has a kustomization file inside of the repository. */
async function existingComponents(
  components: readonly string[],
  { appPath, root, logger }: KustomizeRequest,
): Promise<string[]> {
  const found: string[] = [];
  for (const component of components) {
    const directory = join(appPath, component);
    if (await hasKustomization(directory, root)) {
      logger.info(`Adding component '${component}' to kustomization.yaml`);
      found.push(component);
    } else {
      logger.info(
        `Ignoring component '${relative(root, directory)}': directory does not exist or unable to find one of ${KUSTOMIZATION_NAMES.join(', ')}`,
      );
    }
  }
  return found;
}

async function hasKustomization(directory: string, root: string): Promise<boolean> {
  for (const name of KUSTOMIZATION_NAMES) {
    try {
      const path = await resolveInside(join(directory, name), root);
      if (path !== undefined && (await stat(path)).isFile()) return true;
    } catch {
      // Not there, or not readable.
    }
  }
  return false;
}

async function buildArguments({
  buildOptions,
  binary,
  kubeVersion,
  apiVersions,
  logger,
}: KustomizeRequest): Promise<string[]> {
  const args = buildOptions.split(/\s+/).filter((word) => word !== '');
  if (!buildOptions.includes('--enable-helm')) return args;
  if (isOlderThan(await kustomizeVersion(binary, logger), 'v5.3.0')) return args;
  if (kubeVersion !== '') args.push('--helm-kube-version', kubeVersion);
  for (const version of apiVersions) args.push('--helm-api-versions', version);
  return args;
}

const versions = new Map<string, Version>();
const isOlderThan = (version: Version, other: string): boolean =>
  compareVersions(version, parseVersion(other)) < 0;

/** The version of a kustomize command. A version that cannot be read counts as a very new one. */
async function kustomizeVersion(binary: string, logger: Logger): Promise<Version> {
  let version = versions.get(binary);
  if (version === undefined) {
    try {
      const text = await kustomizeVersionText(binary);
      const [match = ''] = VERSION.exec(text) ?? [];
      version = tryParseVersion(match);
      if (!version) {
        const problem = `expected string that includes semver formatted version but got: '${text}'`;
        throw new ArgoError('INTERNAL', problem);
      }
    } catch (error) {
      logger.warn(`Failed to parse kustomize version: ${errorMessage(error)}`);
      version = parseVersion('v99.99.99');
    }
    versions.set(binary, version);
  }
  return version;
}

const VERSION =
  /v?([0-9]+)(\.[0-9]+)?(\.[0-9]+)?(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?/;

/** What `kustomize version` prints, for example `v5.8.3`. */
export async function kustomizeVersionText(binary = DEFAULT_BINARY, logger = silentLogger): Promise<string> {
  try {
    const output = await runCommand(binary, ['version', '--short'], { logger });
    return output
      .trim()
      .replace(/^\{/, '')
      .replace(/\}$/, '')
      .trim()
      .replaceAll('  ', ' ')
      .replace(/^kustomize\//, '');
  } catch (error) {
    throw wrapError('could not get kustomize version', error);
  }
}

/** The images of all containers in the objects, sorted. */
export function imagesOf(objects: readonly unknown[]): string[] {
  const images: string[] = [];
  const pending: unknown[] = [...objects];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (!isObject(item)) continue;
    for (const [key, value] of Object.entries(item)) {
      if (isObject(value)) pending.push(value);
      if (!Array.isArray(value)) continue;
      if (key !== 'containers' && key !== 'initContainers') {
        // The original does not look into lists of lists.
        for (const child of value) if (isObject(child)) pending.push(child);
        continue;
      }
      for (const container of value) {
        if (isObject(container) && Object.hasOwn(container, 'image')) images.push(String(container['image']));
      }
    }
  }
  return images.sort(compareStrings);
}
