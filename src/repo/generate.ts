/** Turns the files of an application source into Kubernetes manifests. */
import { lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { ApplicationSource } from '../api/types.ts';
import { throwIfAborted } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { fileError } from '../files.ts';
import { type CredentialContext, gitCredentials } from '../git/creds.ts';
import { quote } from '../gotemplate/strconv.ts';
import { isObject, type JsonObject, stringifyJson } from '../json/index.ts';
import { isCrd } from '../kube/types.ts';
import { wrapCause } from '../settings/status-error.ts';
import { setAppInstance } from '../tracking/index.ts';
import { directoryManifests } from './directory.ts';
import { buildEnvironment, environmentEntries, pluginEnvironment } from './environment.ts';
import { isInside, resolveDirectory, type TempPaths, walk } from './files.ts';
import { renderChart } from './helm-chart.ts';
import { buildKustomization, KUSTOMIZATION_NAMES, kustomizeBinary } from './kustomize.ts';
import { findPlugin, type PluginContext, pluginManifests } from './plugins.ts';
import {
  apiVersionsOf,
  explicitSourceType,
  isSourceTypeEnabled,
  kubeVersionOf,
  mergeSourceOverrides,
  plainKubeVersion,
  type SourceType,
} from './source.ts';
import type { ManifestRequest, ManifestResponse } from './types.ts';

/** Where the source is, and what is needed to generate its manifests. */
export interface GenerateContext extends PluginContext {
  /** Directory of the application, below `root`. */
  appPath: string;
  /** Root of the repository; nothing outside of it is read. */
  root: string;
  /** Resolved commit or version, for the build environment. */
  revision: string;
  /** Uses the Helm settings of the user who runs the command, for rendering local files. */
  isLocal?: boolean;
  credentials: CredentialContext;
  /** Limit for the size of all files of a plain directory together; 0 means no limit. */
  maxCombinedSize: number;
  /** Where the repositories of other sources are checked out. */
  repositories?: TempPaths | undefined;
  /** Sends plugins only the directories that the `manifest-generate-paths` annotation names. */
  usesGeneratePaths?: boolean;
  /** Called when a plugin has its own copy of the files, so that the repository can be used for something else. */
  onFilesPacked?: () => void;
}

/** Generates the manifests of a request, with the tracking information of the application. */
export async function generateManifests(
  request: ManifestRequest,
  context: GenerateContext,
): Promise<ManifestResponse> {
  const env = buildEnvironment(request, context.revision);
  const { type, source } = await detectSourceType(
    request.applicationSource,
    request.appName ?? '',
    request.enabledSourceTypes,
    { ...context, env: environmentEntries(env) },
  ).catch((error: unknown) => {
    throwIfAborted(context.signal);
    throw wrapCause('error getting app source type', error);
  });
  const { objects, commands } = await generators[type]({ ...request, applicationSource: source }, context);
  const manifests = objects.flatMap(expandList).map((object) => stringifyJson(tracked(object, request)));
  return { manifests, sourceType: type, commands };
}

interface Generated {
  objects: JsonObject[];
  commands: string[];
}

type Generator = (request: ManifestRequest, context: GenerateContext) => Promise<Generated>;

const generators: Record<SourceType, Generator> = {
  Helm: async (request, context) => {
    const { objects, command } = await renderChart(request, {
      ...context,
      env: buildEnvironment(request, context.revision),
      allowedSchemes: request.helmOptions?.ValuesFileSchemes ?? [],
      refSources: request.refSources,
      repositories: context.repositories,
    });
    return { objects, commands: [command] };
  },

  Kustomize: async (request, context) => {
    const { applicationSource: source, kustomizeOptions } = request;
    const { logger } = context;
    let binary: string;
    try {
      binary = kustomizeBinary(kustomizeOptions, source, logger);
    } catch (error) {
      throw wrapCause('error getting kustomize binary path', error);
    }
    return buildKustomization({
      ...context,
      repo: request.repo,
      options: source.kustomize,
      binary,
      buildOptions: kustomizeOptions?.BuildOptions ?? '',
      env: buildEnvironment(request, context.revision),
      kubeVersion: plainKubeVersion(kubeVersionOf(source, request.kubeVersion)),
      apiVersions: apiVersionsOf(source, request.apiVersions),
    });
  },

  Plugin: async (request, context) => {
    const { applicationSource: source, repo, kubeVersion = '', apiVersions = [] } = request;
    const { appPath, root, logger, usesGeneratePaths } = context;
    try {
      const own = [
        `KUBE_VERSION=${plainKubeVersion(kubeVersion)}`,
        `KUBE_API_VERSIONS=${apiVersions.join(',')}`,
      ];
      const variables = environmentEntries(buildEnvironment(request, context.revision));
      const env = pluginEnvironment([...variables, ...own], source.plugin);
      const paths = usesGeneratePaths ? (request.annotationManifestGeneratePaths ?? '') : '';
      const filesRoot = await commonDirectory(paths, appPath, root, logger);
      const run = { ...context, name: source.plugin?.name ?? '', filesRoot };
      const credentials = gitCredentials(repo, context.credentials);
      return {
        objects: await pluginManifests({ appPath, root, env }, { ...run, credentials }),
        commands: [],
      };
    } catch (error) {
      throwIfAborted(context.signal);
      throw wrapCause(`CMP processing failed for application ${quote(request.appName ?? '')}`, error);
    }
  },

  Directory: async (request, context) => {
    const objects = await directoryManifests({
      ...context,
      options: request.applicationSource.directory ?? {},
      env: buildEnvironment(request, context.revision),
      isJsonnetEnabled: isSourceTypeEnabled('Directory', request.enabledSourceTypes),
      logger: context.logger.with({ application: request.appName ?? '' }),
    });
    return { objects, commands: [] };
  },
};

/** The items of a list; a list without items has none. */
function expandList(object: JsonObject): JsonObject[] {
  const { items } = object;
  if (Array.isArray(items)) {
    return items.map((item: unknown) => {
      if (isObject(item)) return item;
      throw new ArgoError(
        'MANIFEST_GENERATION_FAILED',
        'items member is not an object: map[string]interface {}',
      );
    });
  }
  const isNullList = items === null && !('spec' in object) && !('status' in object);
  return isNullList ? [] : [object];
}

function tracked(object: JsonObject, request: ManifestRequest): JsonObject {
  const { appLabelKey: labelKey, appName, namespace = '', trackingMethod = '', installationID } = request;
  if (!labelKey || !appName || isCrd(object)) return object;
  try {
    return setAppInstance(object, {
      labelKey,
      appName,
      namespace,
      trackingMethod,
      ...(installationID === undefined ? {} : { installationId: installationID }),
    });
  } catch (error) {
    throw wrapCause('failed to set app instance tracking info on manifest', error);
  }
}

/** Where to look for the type of a source. */
export interface DetectionContext extends PluginContext {
  appPath: string;
  root: string;
  /** Variables for plugins as `NAME=value`. */
  env: readonly string[];
}

/** Finds out how to generate the manifests of a source. Also returns the source with the overrides in its directory. */
export async function detectSourceType(
  source: ApplicationSource,
  appName: string,
  enabledTypes: Readonly<Record<string, boolean>> | undefined,
  context: DetectionContext,
): Promise<{ type: SourceType; source: ApplicationSource }> {
  const { appPath, logger } = context;
  const merged = await mergeSourceOverrides(source, appPath, appName).catch((error: unknown) => {
    throw wrapCause('error while parsing source parameters', error);
  });
  const explicit = explicitSourceType(merged);
  if (explicit !== undefined) {
    if (isSourceTypeEnabled(explicit, enabledTypes)) return { type: explicit, source: merged };
    logger.debug(`Manifest generation is disabled for '${explicit}'. Assuming plain YAML manifest.`);
    return { type: 'Directory', source: merged };
  }
  try {
    const types = await discoverApplications(enabledTypes, context);
    return { type: types.get('.') ?? 'Directory', source: merged };
  } catch (error) {
    throwIfAborted(context.signal);
    throw wrapCause('error getting app source type', error);
  }
}

/** Finds the directories with charts and kustomizations, by relative path. A plugin takes the whole directory. */
export async function discoverApplications(
  enabledTypes: Readonly<Record<string, boolean>> | undefined,
  context: DetectionContext,
): Promise<Map<string, SourceType>> {
  const { appPath, signal } = context;
  const plugin = await findPlugin('', context, context).catch(() => throwIfAborted(signal));
  if (plugin) {
    plugin.close();
    return new Map([['.', 'Plugin']]);
  }
  const isHelmEnabled = isSourceTypeEnabled('Helm', enabledTypes);
  const isKustomizeEnabled = isSourceTypeEnabled('Kustomize', enabledTypes);
  const types = new Map<string, SourceType>();
  // An application that is a link itself has no files, as in the original.
  const info = await lstat(appPath).catch((error: unknown) => {
    throw fileError(error);
  });
  if (info.isSymbolicLink()) return types;
  for await (const { relativePath, entry } of walk(appPath, undefined, signal)) {
    if (entry.isDirectory()) continue;
    if (isHelmEnabled && entry.name.endsWith('Chart.yaml')) types.set(dirname(relativePath), 'Helm');
    if (isKustomizeEnabled && KUSTOMIZATION_NAMES.includes(entry.name))
      types.set(dirname(relativePath), 'Kustomize');
  }
  return types;
}

/** The directory that contains the application and everything its annotation names. */
async function commonDirectory(
  annotation: string,
  appPath: string,
  root: string,
  logger: GenerateContext['logger'],
): Promise<string> {
  const names = annotation.split(';').filter((name) => name !== '');
  if (names.length === 0) return root;
  let common = appPath;
  for (const name of names) {
    const path = isAbsolute(name) ? name : join('/', relative(root, appPath), name);
    const target = await resolveDirectory(root, path, logger).catch(() => root);
    while (!isInside(target, common)) common = dirname(common);
  }
  return common;
}
