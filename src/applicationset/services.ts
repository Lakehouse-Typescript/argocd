/** Puts together what generators work with. */
import type { Environment } from '../git/env.ts';
import { TokenSource } from '../git/tokens.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { MetricsRegistry } from '../metrics/registry.ts';
import type { SettingsManager } from '../settings/manager.ts';
import { settingsDatabase } from './database.ts';
import type { GeneratorServices } from './generators/index.ts';
import { type ObjectReader, objectReader } from './kubernetes.ts';
import { gitHubMetrics } from './metrics/github.ts';
import type { KubernetesApi, RepoFiles } from './ports.ts';

/** How generators may use SCM providers. */
export interface ScmOptions {
  /** Default true. */
  enabled?: boolean;
  /** API URLs that ApplicationSets may use besides the public services; all when it is empty. */
  allowedProviders?: readonly string[];
  /** File with certificate authorities of the providers. */
  rootCaPath?: string;
  /** Proxy for requests to the providers only. */
  proxyUrl?: string;
  /** Hosts, separated by commas, that are reached without the proxy. */
  noProxy?: string;
  /** Only read secrets with the label `argocd.argoproj.io/secret-type: scm-creds`. */
  strictTokenRefs?: boolean;
  /** Count requests to GitHub. */
  gitHubApiMetrics?: boolean;
}

/** Options of {@link generatorServices}. */
export interface GeneratorServicesOptions {
  /** The cluster that Argo CD runs in. A `KubeClient` fits; the caller closes it. */
  kube: KubernetesApi;
  /** The settings of Argo CD; they also say in which namespace it is. The caller closes them. */
  settings: SettingsManager;
  /** Reads repositories. A `RepoService` fits. */
  repositories: RepoFiles;
  scm?: ScmOptions;
  /** Check out Git submodules; default true. */
  submoduleEnabled?: boolean;
  /** Use globs in which `*` does not cross directories for the files of the Git generator. */
  newGitFileGlobbing?: boolean;
  /** Has tokens that are used when an ApplicationSet does not name one. */
  env?: Environment;
  logger?: Logger;
}

/**
 * Everything that generators need. It remembers tokens of GitHub Apps, so it should live as long as its user.
 *
 * @param reader Reads the other objects that generators refer to; by default from the API server.
 */
export function generatorServices(
  options: GeneratorServicesOptions,
  metrics?: MetricsRegistry,
  reader: ObjectReader = objectReader(options.kube, false),
): GeneratorServices {
  const { kube, settings, repositories, scm = {}, env = process.env, logger = silentLogger } = options;
  return {
    kube,
    reader,
    database: settingsDatabase(settings, logger),
    repositories,
    scm: {
      isEnabled: scm.enabled !== false,
      allowedProviders: scm.allowedProviders ?? [],
      rootCaPath: scm.rootCaPath ?? '',
      isStrict: scm.strictTokenRefs === true,
      proxy: { proxy: scm.proxyUrl ?? '', noProxy: scm.noProxy ?? '' },
      tokens: new TokenSource({ env, logger }),
      ...(metrics && scm.gitHubApiMetrics && { gitHubMetrics: gitHubMetrics(metrics) }),
      env,
    },
    namespace: settings.getNamespace(),
    submoduleEnabled: options.submoduleEnabled ?? true,
    newGitFileGlobbing: options.newGitFileGlobbing === true,
    logger,
  };
}
