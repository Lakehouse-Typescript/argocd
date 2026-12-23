/** The settings of a repo server, and the environment variables of the original for them. */
import type { TrustPaths } from '../git/certs.ts';
import { trustPathsFromEnv } from '../git/certs.ts';
import { booleanFromEnv, durationFromEnv, type Environment, numberFromEnv } from '../git/env.ts';
import { gpgHomeFromEnv, isGpgEnabled } from '../git/gpg.ts';
import type { TokenSource } from '../git/tokens.ts';
import { isQuantity, quantityValue } from '../kube/quantity.ts';
import type { Logger } from '../log.ts';
import type { Cache } from './cache.ts';
import type { PauseSettings } from './manifest-cache.ts';
import type { RepoMetrics } from './metrics.ts';
import { pluginSocketsFromEnv } from './plugin-protocol.ts';

/** Limits for files, in bytes. `Infinity` turns a limit off. */
export interface SizeLimits {
  /** All manifests of a plain directory together; 10 million by default. */
  directoryManifests: number;
  /** An archive that a user sends for {@link RepoService.generateManifestWithFiles}; 100 million by default. */
  streamedArchive: number;
  /** The files in such an archive; 1 billion by default. */
  streamedFiles: number;
  /** The files of a Helm chart; 1 billion by default. */
  helmChart: number;
  /** The index of a Helm repository; 1 billion by default. */
  helmIndex: number;
  /** The files of an OCI image; 1 billion by default. */
  ociImage: number;
}

/** Options of {@link RepoServer.start}. */
export interface RepoServerOptions {
  /** Where results are kept; in memory by default. */
  cache?: Cache;
  /** How long results for a fixed revision are kept; 24 hours by default. */
  repoCacheExpirationMs?: number;
  /** How long the commit of a branch or tag is kept; 3 minutes by default. */
  revisionCacheExpirationMs?: number;
  /** How long others wait for a request that lists the references of a repository; 10 seconds by default. */
  revisionCacheLockTimeoutMs?: number;
  /**
   * Directory for clones, which are used again after a restart. No other process may use it. By default they are in a
   * temporary directory that is deleted by `close()`.
   */
  rootDirectory?: string;
  /** When to stop generating manifests that fail; by default after 3 times, for one hour. */
  pause?: Partial<PauseSettings>;
  /** How many manifest requests may run at the same time; 0, the default, for no limit. */
  parallelismLimit?: number;
  /** How many Git servers may be asked for their references at the same time; 0, the default, for no limit. */
  gitListLimit?: number;
  limits?: Partial<SizeLimits>;
  /** Lists directories such as `.github` for ApplicationSets. */
  includeHiddenDirectories?: boolean;
  /** Accepts sources with links to files outside of them. They can then read files of this machine. */
  allowOutOfBoundsSymlinks?: boolean;
  /** Checks out Git submodules; on by default. */
  submodules?: boolean;
  /** Overrides Git settings that would disturb Argo CD; on by default. */
  builtInGitConfig?: boolean;
  /** Media types of image layers that may be unpacked. */
  ociLayerMediaTypes?: readonly string[];
  /** `User-Agent` for requests to Helm repositories and registries. */
  userAgent?: string;
  /** Directory with the sockets of config management plugins. */
  pluginSocketDirectory?: string;
  /** Globs for files that plugins do not get. */
  pluginTarExclusions?: readonly string[];
  /** Sends plugins only the directories that the `manifest-generate-paths` annotation names. */
  pluginUsesGeneratePaths?: boolean;
  /** Socket on which `git` asks for passwords, to share it with plugins; a private one by default. */
  askPassSocket?: string;
  /** Checks signatures with the keys in a directory: one file per key, named by the key's id. */
  gpg?: { home: string; keysDirectory: string };
  /** Custom certificates and SSH known hosts. */
  trust?: TrustPaths;
  /** Fetches access tokens of GitHub, Google and Azure. */
  tokens?: TokenSource;
  metrics?: RepoMetrics;
  /** Variables with further settings for Git; the ones of this process by default. */
  env?: Environment;
  logger?: Logger;
}

/** Layers with files that can be unpacked. */
export const DEFAULT_LAYER_TYPES: readonly string[] = [
  'application/vnd.oci.image.layer.v1.tar',
  'application/vnd.oci.image.layer.v1.tar+gzip',
  'application/vnd.cncf.helm.chart.content.v1.tar+gzip',
];

/** The limits of the original. */
export const DEFAULT_LIMITS: SizeLimits = {
  directoryManifests: 10e6,
  streamedArchive: 100e6,
  streamedFiles: 1e9,
  helmChart: 1e9,
  helmIndex: 1e9,
  ociImage: 1e9,
};

/** Reads the settings that the original takes from environment variables. */
export function repoServerOptionsFromEnv(env: Environment = process.env): RepoServerOptions {
  const server = (name: string): string => `ARGOCD_REPO_SERVER_${name}`;
  const isOn = (name: string, fallback = false): boolean => booleanFromEnv(env, server(name), fallback);
  const size = (name: string, fallback: number): number => sizeFromEnv(env, server(name), fallback);
  const layerTypes = listFromEnv(env, server('OCI_LAYER_MEDIA_TYPES'), ',');
  const userAgent = env['ARGOCD_HELM_USER_AGENT'];
  const askPassSocket = env['ARGOCD_ASK_PASS_SOCK'];
  const defaults = DEFAULT_LIMITS;
  return {
    repoCacheExpirationMs: durationFromEnv(env, 'ARGOCD_REPO_CACHE_EXPIRATION', 24 * 60 * 60_000),
    revisionCacheExpirationMs: durationFromEnv(env, 'ARGOCD_RECONCILIATION_TIMEOUT', 3 * 60_000),
    revisionCacheLockTimeoutMs: durationFromEnv(env, 'ARGOCD_REVISION_CACHE_LOCK_TIMEOUT', 10_000),
    pause: {
      afterFailures: numberFromEnv(env, 'ARGOCD_PAUSE_GEN_AFTER_FAILED_ATTEMPTS', 3),
      minutes: numberFromEnv(env, 'ARGOCD_PAUSE_GEN_MINUTES', 60),
      requests: numberFromEnv(env, 'ARGOCD_PAUSE_GEN_REQUESTS', 0),
    },
    parallelismLimit: numberFromEnv(env, server('PARALLELISM_LIMIT'), 0),
    gitListLimit: numberFromEnv(env, 'ARGOCD_GIT_LS_REMOTE_PARALLELISM_LIMIT', 0),
    limits: {
      directoryManifests: size('MAX_COMBINED_DIRECTORY_MANIFESTS_SIZE', defaults.directoryManifests),
      streamedArchive: size('STREAMED_MANIFEST_MAX_TAR_SIZE', defaults.streamedArchive),
      streamedFiles: size('STREAMED_MANIFEST_MAX_EXTRACTED_SIZE', defaults.streamedFiles),
      helmChart: isOn('DISABLE_HELM_MANIFEST_MAX_EXTRACTED_SIZE')
        ? Number.POSITIVE_INFINITY
        : size('HELM_MANIFEST_MAX_EXTRACTED_SIZE', defaults.helmChart),
      helmIndex: size('HELM_MANIFEST_MAX_INDEX_SIZE', defaults.helmIndex),
      ociImage: isOn('DISABLE_OCI_MANIFEST_MAX_EXTRACTED_SIZE')
        ? Number.POSITIVE_INFINITY
        : size('OCI_MANIFEST_MAX_EXTRACTED_SIZE', defaults.ociImage),
    },
    includeHiddenDirectories: isOn('INCLUDE_HIDDEN_DIRECTORIES'),
    allowOutOfBoundsSymlinks: isOn('ALLOW_OUT_OF_BOUNDS_SYMLINKS'),
    submodules: booleanFromEnv(env, 'ARGOCD_GIT_MODULES_ENABLED', true),
    builtInGitConfig: isOn('ENABLE_BUILTIN_GIT_CONFIG', true),
    ...(layerTypes.length > 0 ? { ociLayerMediaTypes: layerTypes } : {}),
    ...(userAgent ? { userAgent } : {}),
    pluginSocketDirectory: pluginSocketsFromEnv(env),
    pluginTarExclusions: listFromEnv(env, server('PLUGIN_TAR_EXCLUSIONS'), ';'),
    pluginUsesGeneratePaths: isOn('PLUGIN_USE_MANIFEST_GENERATE_PATHS'),
    ...(askPassSocket ? { askPassSocket } : {}),
    ...(isGpgEnabled(env)
      ? {
          gpg: {
            home: gpgHomeFromEnv(env),
            keysDirectory: env['ARGOCD_GPG_DATA_PATH'] || '/app/config/gpg/source',
          },
        }
      : {}),
    trust: trustPathsFromEnv(env),
    env,
  };
}

const listFromEnv = (env: Environment, name: string, separator: string): string[] =>
  (env[name] ?? '')
    .split(separator)
    .map((item) => item.trim())
    .filter((item) => item !== '');

function sizeFromEnv(env: Environment, name: string, fallback: number): number {
  const text = env[name] ?? '';
  return isQuantity(text) ? quantityValue(text) : fallback;
}
