/** What an application source asks for: its type, defaults, and overrides in the repository. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApplicationSource, ApplicationSourceHelm } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { statIfExists } from '../files.ts';
import { cloneJson, isObject } from '../json/index.ts';
import { applyMergePatch } from '../json/patch.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';
import { decodeSource } from './source-shape.ts';

/** How the manifests of a source are generated. */
export type SourceType = 'Helm' | 'Kustomize' | 'Directory' | 'Plugin';

/** False when the settings switch off a source type. */
export const isSourceTypeEnabled = (
  type: SourceType,
  enabled: Readonly<Record<string, boolean>> | undefined,
): boolean => !enabled || !Object.hasOwn(enabled, type) || enabled[type] !== false;

/** The type that a source names by having options for it; `undefined` when it must be found out from the files. */
export function explicitSourceType(source: ApplicationSource): SourceType | undefined {
  const types: SourceType[] = [];
  if (source.kustomize) types.push('Kustomize');
  if (source.helm) types.push('Helm');
  if (source.directory) types.push('Directory');
  if (source.plugin) types.push('Plugin');
  if (types.length > 1) {
    throw new ArgoError('INVALID_ARGUMENT', `multiple application sources defined: ${types.join(',')}`);
  }
  return types[0];
}

/** False when generating the manifests changes files, so that it needs the repository for itself. */
export function allowsConcurrentProcessing({ kustomize }: ApplicationSource): boolean {
  if (!kustomize) return true;
  const { images, commonLabels, commonAnnotations, patches, components, replicas } = kustomize;
  const isEdited =
    [images, patches, components, replicas].some((items) => items && items.length > 0) ||
    [commonLabels, commonAnnotations].some((entries) => entries && Object.keys(entries).length > 0);
  return !isEdited && !kustomize.namePrefix && !kustomize.nameSuffix && !kustomize.namespace;
}

/** Namespace to generate manifests for. */
export const namespaceOf = (source: ApplicationSource, fallback = ''): string =>
  source.helm?.namespace || source.kustomize?.namespace || fallback;

/** Kubernetes version to generate manifests for. */
export const kubeVersionOf = (source: ApplicationSource, fallback = ''): string =>
  source.helm?.kubeVersion || source.kustomize?.kubeVersion || fallback;

/** API versions to generate manifests for. */
export function apiVersionsOf(source: ApplicationSource, fallback: string[] = []): string[] {
  const { helm, kustomize } = source;
  if (helm?.apiVersions?.length) return helm.apiVersions;
  return kustomize?.apiVersions?.length ? kustomize.apiVersions : fallback;
}

/** The Helm values that are part of the source, as YAML; `valuesObject` wins over `values`. */
export const inlineValues = (helm: ApplicationSourceHelm): string =>
  helm.valuesObject === undefined || helm.valuesObject === null
    ? (helm.values ?? '')
    : stringifyYaml(helm.valuesObject);

/**
 * A Kubernetes version without what follows the numbers, as in `v1.31.2-gke.100`, which some versions of Helm
 * do not accept.
 */
export function plainKubeVersion(version: string): string {
  if (version === '') return '';
  const fail = (problem: string): ArgoError =>
    new ArgoError('INVALID_ARGUMENT', `could not parse kubernetes version ${version}: ${problem}`);
  const [, numbers] = /^\s*v?([0-9]+(?:\.[0-9]+)*)[^\n]*$/.exec(version) ?? [];
  const quoted = JSON.stringify(version);
  if (numbers === undefined) throw fail(`could not parse ${quoted} as version`);
  const parts = numbers.split('.');
  if (parts.length < 2) throw fail(`illegal version string ${quoted}`);
  const [major = ''] = parts;
  if (major.startsWith('0') && major !== '0')
    throw fail(`illegal zero-prefixed version component ${JSON.stringify(major)} in ${quoted}`);
  return parts.map((part) => BigInt(part)).join('.');
}

/**
 * Returns the source with the overrides from `.argocd-source.yaml` and `.argocd-source-<appName>.yaml` in the
 * directory of the application. They cannot change where the source comes from.
 */
export async function mergeSourceOverrides(
  source: ApplicationSource,
  appPath: string,
  appName: string,
): Promise<ApplicationSource> {
  let merged = cloneJson(source);
  const names = ['.argocd-source.yaml', ...(appName === '' ? [] : [`.argocd-source-${appName}.yaml`])];
  for (const path of names.map((name) => join(appPath, name))) {
    const info = await statIfExists(path);
    if (!info || info.isDirectory()) continue;
    try {
      const patch = parseYaml(await readFile(path, 'utf8'));
      if (!isObject(patch) && !Array.isArray(patch))
        throw new ArgoError('INVALID_ARGUMENT', 'Invalid JSON Patch');
      merged = decodeSource(applyMergePatch(merged, patch), merged);
    } catch (error) {
      const code = error instanceof ArgoError ? error.code : 'INTERNAL';
      throw new ArgoError(code, `${path}: ${errorMessage(error)}`, { cause: error });
    }
  }
  const { chart, path, repoURL, targetRevision } = source;
  const { chart: _chart, path: _path, repoURL: _url, targetRevision: _revision, ...rest } = merged;
  return {
    repoURL,
    ...(chart === undefined ? {} : { chart }),
    ...(path === undefined ? {} : { path }),
    ...(targetRevision === undefined ? {} : { targetRevision }),
    ...rest,
  };
}
