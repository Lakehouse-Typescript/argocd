/** Settings of Kustomize and Helm. */
import type { HelmOptions, KustomizeOptions, KustomizeVersion } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { sortedKeys } from '../json/index.ts';
import type { Data } from './objects.ts';

const BUILD_OPTIONS = 'kustomize.buildOptions';
const VERSION_PREFIXES = ['kustomize.version', 'kustomize.path'];

/**
 * Reads `kustomize.buildOptions`, `kustomize.path.<version>` (or `kustomize.version.<version>`) and
 * `kustomize.buildOptions.<version>`. Throws CONFIG_INVALID when a version is there twice.
 */
export function parseKustomizeSettings(data: Data): KustomizeOptions {
  const versions = new Map<string, KustomizeVersion>();
  for (const key of sortedKeys(Object.fromEntries(data))) {
    const prefix = VERSION_PREFIXES.find((candidate) => key.startsWith(candidate));
    if (prefix === undefined) continue;
    const name = key.slice(prefix.length + 1);
    if (versions.has(name))
      throw new ArgoError(
        'CONFIG_INVALID',
        `failed to add kustomize version from ${quote(key)}: found duplicate kustomize version: ${name}`,
      );
    const buildOptions = data.get(`${BUILD_OPTIONS}.${name}`) ?? '';
    versions.set(name, { Name: name, Path: data.get(key) ?? '', BuildOptions: buildOptions });
  }
  return {
    BuildOptions: data.get(BUILD_OPTIONS) ?? '',
    BinaryPath: '',
    Versions: versions.size === 0 ? null : [...versions.values()],
  };
}

/** Reads `helm.valuesFileSchemes`: from where values files may be downloaded, `https` and `http` by default. */
export function parseHelmSettings(data: Data): HelmOptions {
  const value = data.get('helm.valuesFileSchemes');
  if (value === undefined) return { ValuesFileSchemes: ['https', 'http'] };
  const schemes = splitList(value);
  return { ValuesFileSchemes: schemes.length === 0 ? null : schemes };
}

/** The non-empty parts of a list with commas. */
export const splitList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
