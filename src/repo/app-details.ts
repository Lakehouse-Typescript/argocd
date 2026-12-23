/** Tells what an application source offers for configuration: parameters, value files and images. */
import type { ApplicationSource } from '../api/types.ts';
import { withContext } from '../errors.ts';
import { proxyOf } from '../git/creds.ts';
import { causeText, wrapCause } from '../settings/status-error.ts';
import type { Checkout } from './checkout.ts';
import { buildEnvironment, pluginEnvironment } from './environment.ts';
import { resolveValueFile } from './files.ts';
import { detectSourceType, type GenerateContext } from './generate.ts';
import { checkHelmVersion, dependencyRepositories } from './helm-chart.ts';
import { HelmCommand } from './helm-command.ts';
import { listValueFiles, readFileIfExists, resolveValueFiles, valueFileParameters } from './helm-values.ts';
import { buildKustomization, imagesOf, kustomizeBinary } from './kustomize.ts';
import { packForPlugin } from './plugin-client.ts';
import { findPlugin, withCause } from './plugins.ts';
import type {
  HelmAppSpec,
  KustomizeAppSpec,
  PluginAppSpec,
  RepoAppDetailsResponse,
  RepoServerAppDetailsQuery,
} from './types.ts';

/** Finds the type of an application source and what can be configured. */
export async function describeSource(
  query: RepoServerAppDetailsQuery,
  checkout: Checkout,
  context: Omit<GenerateContext, 'appPath' | 'root' | 'revision'>,
): Promise<RepoAppDetailsResponse> {
  const { appPath } = await checkout.open();
  const { root, revision, commit } = checkout;
  const { source, appName = '' } = query;
  const env = [...variablesOf(query), `ARGOCD_APP_REVISION=${revision}`];
  const place = { ...context, appPath, root, revision: commit };
  const found = await detectSourceType(source, appName, query.enabledSourceTypes, { ...place, env });
  const { type } = found;
  if (type === 'Helm') return { type, helm: await describeChart(query, found.source, place) };
  if (type === 'Kustomize')
    return { type, kustomize: await describeKustomization(query, found.source, place) };
  if (type === 'Plugin') {
    try {
      return { type, plugin: await describePlugin(query, found.source, place) };
    } catch (error) {
      throw wrapCause('failed to populate plugin app details', error);
    }
  }
  return { type };
}

const variablesOf = ({ repo, source, appName = '' }: RepoServerAppDetailsQuery): string[] => [
  `ARGOCD_APP_NAME=${appName}`,
  `ARGOCD_APP_SOURCE_REPO_URL=${repo.repo ?? ''}`,
  `ARGOCD_APP_SOURCE_PATH=${source.path ?? ''}`,
  `ARGOCD_APP_SOURCE_TARGET_REVISION=${source.targetRevision ?? ''}`,
];

async function describeChart(
  query: RepoServerAppDetailsQuery,
  { helm = {} }: ApplicationSource,
  context: GenerateContext,
): Promise<HelmAppSpec> {
  const { appPath, root, logger, signal } = context;
  const valueFiles = await listValueFiles(appPath, signal);
  // Only to find mistakes in the chart.
  await dependencyRepositories(appPath, query.repos ?? [], []);
  checkHelmVersion(helm.version);
  const selected = await withContext(
    'failed to resolve value files',
    resolveValueFiles(helm, {
      appPath,
      root,
      env: [],
      allowedSchemes: query.helmOptions?.ValuesFileSchemes ?? [],
      refSources: query.refSources,
      repositories: context.repositories,
      logger,
    }),
  );
  const file = await resolveValueFile(appPath, root, 'values.yaml', [], logger).catch((error: unknown) => {
    logger.warn(`Values file ${appPath}/values.yaml is not allowed: ${causeText(error)}`);
    return undefined;
  });
  const values = file && (await readFileIfExists(file.path));
  const defaults = file && (await inspectValues(query, context));
  const parameters = await valueFileParameters(defaults, selected, signal);
  return {
    ...(valueFiles.length > 0 ? { valueFiles } : {}),
    ...(values ? { values } : {}),
    ...(parameters.size > 0 ? { parameters: [...parameters].map(([name, value]) => ({ name, value })) } : {}),
    ...(helm.fileParameters?.length ? { fileParameters: helm.fileParameters } : {}),
  };
}

/** The values of a chart as Helm reads them. */
async function inspectValues(
  { repo }: RepoServerAppDetailsQuery,
  { appPath, logger, signal }: GenerateContext,
): Promise<string> {
  const helm = await HelmCommand.create({ cwd: appPath, proxy: proxyOf(repo), logger, signal });
  try {
    return await withContext('failed to execute helm inspect values command', helm.showValues());
  } finally {
    await helm.close();
  }
}

async function describeKustomization(
  { repo, appName = '', kustomizeOptions }: RepoServerAppDetailsQuery,
  source: ApplicationSource,
  context: GenerateContext,
): Promise<KustomizeAppSpec> {
  let binary: string;
  try {
    binary = kustomizeBinary(kustomizeOptions, source, context.logger);
  } catch (error) {
    throw wrapCause('failed to get kustomize binary path', error);
  }
  const { objects } = await buildKustomization({
    ...context,
    repo,
    options: source.kustomize,
    binary,
    buildOptions: kustomizeOptions?.BuildOptions ?? '',
    env: buildEnvironment({ repo, appName, applicationSource: source }, context.revision),
    kubeVersion: '',
    apiVersions: [],
  });
  const images = imagesOf(objects);
  return images.length > 0 ? { images } : {};
}

async function describePlugin(
  query: RepoServerAppDetailsQuery,
  source: ApplicationSource,
  context: GenerateContext,
): Promise<PluginAppSpec> {
  const { appPath, root, excluded, signal } = context;
  const env = pluginEnvironment(variablesOf(query), source.plugin);
  const client = await withCause(
    'failed to detect CMP for app',
    findPlugin(source.plugin?.name ?? '', { appPath, root, env }, context),
  );
  try {
    const packing = packForPlugin(appPath, root, env, excluded, signal);
    const files = await withCause('error sending file to cmp-server', packing);
    try {
      const announcement = client.parameters(files, signal);
      const parametersAnnouncement = await withCause('failed to get parameter announcement', announcement);
      return parametersAnnouncement.length > 0 ? { parametersAnnouncement } : {};
    } finally {
      await files.close();
    }
  } finally {
    client.close();
  }
}
