/** The program `argocd-repo-server`: generates manifests for the other components. */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cli } from '../cli/cli.ts';
import { CommandError } from '../cli/exit.ts';
import { bool, type FlagValues, int, int64, text, textList, texts } from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { quantityValue } from '../kube/quantity.ts';
import { redisMetrics } from '../metrics/redis.ts';
import { MetricsRegistry } from '../metrics/registry.ts';
import { repoMetrics } from '../repo/metrics.ts';
import { repoServerHandlers } from '../repo/remote.ts';
import { RepoServer } from '../repo/server.ts';
import { DEFAULT_LAYER_TYPES, repoServerOptionsFromEnv } from '../repo/server-options.ts';
import { openProgramCache } from './cache.ts';
import {
  logFlags,
  milliseconds,
  redisFlags,
  repoCacheFlags,
  serverTlsFlags,
  switchFrom,
  tracingFlags,
} from './flags.ts';
import { serveGrpc } from './grpc-service.ts';
import { logStart, program, serviceCommand } from './program.ts';
import { clientChecks, configPath, serverKeyPair, tlsVersions } from './tls.ts';
import { warnAboutTracing } from './tracing.ts';

const PREFIX = 'ARGOCD_REPO_SERVER';

const flags = (read: EnvironmentReader) => {
  const variable = (name: string): string => `${PREFIX}_${name}`;
  const textFrom = (name: string, fallback: string, usage: string) =>
    text({ usage, default: read.text(variable(name), fallback) });
  return {
    ...logFlags(read, PREFIX),
    parallelismlimit: int64({
      usage:
        'Limit on number of concurrent manifests generate requests. Any value less the 1 means no limit.',
      default: read.integer(variable('PARALLELISM_LIMIT'), 0),
    }),
    address: textFrom('LISTEN_ADDRESS', '0.0.0.0', 'Listen on given address for incoming connections'),
    port: int({ usage: 'Listen on given port for incoming connections', default: 8081 }),
    'metrics-address': textFrom('METRICS_LISTEN_ADDRESS', '0.0.0.0', 'Listen on given address for metrics'),
    'metrics-port': int({ usage: 'Start metrics server on given port', default: 8084 }),
    ...tracingFlags(read, PREFIX),
    'max-combined-directory-manifests-size': textFrom(
      'MAX_COMBINED_DIRECTORY_MANIFESTS_SIZE',
      '10M',
      'Max combined size of manifest files in a directory-type Application',
    ),
    'plugin-tar-exclude': texts({
      usage: 'Globs to filter when sending tarballs to plugins.',
      default: [...read.list(variable('PLUGIN_TAR_EXCLUSIONS'), [], ';')],
    }),
    'allow-oob-symlinks': switchFrom(
      read,
      variable('ALLOW_OUT_OF_BOUNDS_SYMLINKS'),
      'Allow out-of-bounds symlinks in repositories (not recommended)',
    ),
    'streamed-manifest-max-tar-size': textFrom(
      'STREAMED_MANIFEST_MAX_TAR_SIZE',
      '100M',
      'Maximum size of streamed manifest archives',
    ),
    'streamed-manifest-max-extracted-size': textFrom(
      'STREAMED_MANIFEST_MAX_EXTRACTED_SIZE',
      '1G',
      'Maximum size of streamed manifest archives when extracted',
    ),
    'helm-manifest-max-extracted-size': textFrom(
      'HELM_MANIFEST_MAX_EXTRACTED_SIZE',
      '1G',
      'Maximum size of helm manifest archives when extracted',
    ),
    'helm-registry-max-index-size': textFrom(
      'HELM_MANIFEST_MAX_INDEX_SIZE',
      '1G',
      'Maximum size of registry index file',
    ),
    'oci-manifest-max-extracted-size': textFrom(
      'OCI_MANIFEST_MAX_EXTRACTED_SIZE',
      '1G',
      'Maximum size of oci manifest archives when extracted',
    ),
    'disable-oci-manifest-max-extracted-size': switchFrom(
      read,
      variable('DISABLE_OCI_MANIFEST_MAX_EXTRACTED_SIZE'),
      'Disable maximum size of oci manifest archives when extracted',
    ),
    'disable-helm-manifest-max-extracted-size': switchFrom(
      read,
      variable('DISABLE_HELM_MANIFEST_MAX_EXTRACTED_SIZE'),
      'Disable maximum size of helm manifest archives when extracted',
    ),
    'include-hidden-directories': switchFrom(
      read,
      variable('INCLUDE_HIDDEN_DIRECTORIES'),
      'Include hidden directories from Git',
    ),
    'plugin-use-manifest-generate-paths': switchFrom(
      read,
      variable('PLUGIN_USE_MANIFEST_GENERATE_PATHS'),
      'Pass the resources described in argocd.argoproj.io/manifest-generate-paths value to the cmpserver to generate the application manifests.',
    ),
    'oci-layer-media-types': textList({
      usage:
        'Comma separated list of allowed media types for OCI media types. This only accounts for media types within layers.',
      default: [...read.list(variable('OCI_LAYER_MEDIA_TYPES'), DEFAULT_LAYER_TYPES)],
    }),
    'enable-builtin-git-config': bool({
      usage:
        'Enable builtin git configuration options that are required for correct argocd-repo-server operation.',
      default: read.boolean(variable('ENABLE_BUILTIN_GIT_CONFIG'), true),
    }),
    'disable-tls': switchFrom(read, variable('DISABLE_TLS'), 'Disable TLS for the repo-server gRPC endpoint'),
    'client-ca-path': textFrom(
      'CLIENT_CA_PATH',
      '/app/config/reposerver/mtls/client-ca.crt',
      'Path to the client CA certificate file for mTLS. Defaults to the auto-mounted Secret path; mTLS is skipped if the file does not exist.',
    ),
    ...serverTlsFlags(read),
    ...redisFlags(read),
    ...repoCacheFlags(read),
  };
};

type Options = FlagValues<ReturnType<typeof flags>>;

async function start(cli: Cli, options: Options): Promise<undefined> {
  logStart(cli, 'ArgoCD Repository Server', { port: options.port });
  warnAboutTracing(cli, options);
  const isEncrypted = !options['disable-tls'];
  const versions = isEncrypted ? tlsVersions(cli, options) : {};
  const registry = new MetricsRegistry();
  const cache = cli.use(
    await openProgramCache(cli, options, {
      metrics: redisMetrics(registry, {
        initiator: 'argocd-repo-server',
        help: 'Number of kubernetes requests executed during application reconciliation.',
        duration: 'argocd_redis_request_duration_seconds',
      }),
    }),
  );
  const limits = limitsOf(options);
  const caPath = options['client-ca-path'];
  if (!isEncrypted && caPath !== '')
    throw new CommandError('--client-ca-path cannot be used when --disable-tls is enabled');
  const checks = isEncrypted ? await clientChecks(cli, caPath) : undefined;
  const pair = isEncrypted
    ? await serverKeyPair(cli, `${configPath(cli)}/reposerver/tls`, ['localhost', 'reposerver'])
    : undefined;
  const server = cli.use(
    await RepoServer.start({
      ...repoServerOptionsFromEnv(cli.env),
      cache: cache.items,
      rootDirectory: join(tmpdir(), '_argocd-repo'),
      repoCacheExpirationMs: milliseconds(options['repo-cache-expiration']),
      revisionCacheExpirationMs: milliseconds(options['revision-cache-expiration']),
      revisionCacheLockTimeoutMs: milliseconds(options['revision-cache-lock-timeout']),
      parallelismLimit: Math.max(0, Number(options.parallelismlimit)),
      limits,
      includeHiddenDirectories: options['include-hidden-directories'],
      allowOutOfBoundsSymlinks: options['allow-oob-symlinks'],
      builtInGitConfig: options['enable-builtin-git-config'],
      ociLayerMediaTypes: options['oci-layer-media-types'],
      pluginTarExclusions: options['plugin-tar-exclude'],
      pluginUsesGeneratePaths: options['plugin-use-manifest-generate-paths'],
      metrics: repoMetrics(registry),
      logger: cli.log,
    }),
  );
  await serveGrpc(cli, {
    name: 'argocd-repo-server',
    services: repoServerHandlers(server),
    registry,
    address: options.address,
    port: options.port,
    metricsAddress: options['metrics-address'],
    metricsPort: options['metrics-port'],
    tls: pair && { cert: pair.certificate, key: pair.privateKey, ...versions, ...checks?.options },
    clientCertificate: checks?.ownCertificate,
    isObserved: true,
  });
}

function limitsOf(options: Options) {
  const size = (name: keyof Options & `${string}-size`): number => {
    const value = options[name];
    if (typeof value !== 'string') throw new ArgoError('INTERNAL', `--${name} is not a size`);
    return Math.ceil(quantityValue(value));
  };
  const unlimited = Number.POSITIVE_INFINITY;
  return {
    directoryManifests: size('max-combined-directory-manifests-size'),
    streamedArchive: size('streamed-manifest-max-tar-size'),
    streamedFiles: size('streamed-manifest-max-extracted-size'),
    helmChart: options['disable-helm-manifest-max-extracted-size']
      ? unlimited
      : size('helm-manifest-max-extracted-size'),
    helmIndex: size('helm-registry-max-index-size'),
    ociImage: options['disable-oci-manifest-max-extracted-size']
      ? unlimited
      : size('oci-manifest-max-extracted-size'),
  };
}

export const repoServerProgram = program(
  serviceCommand({
    name: 'argocd-repo-server',
    short: 'Run ArgoCD Repository Server',
    long: 'ArgoCD Repository Server is an internal service which maintains a local cache of the Git repository holding the application manifests, and is responsible for generating and returning the Kubernetes manifests.  This command runs Repository Server in the foreground.  It can be configured by following options.',
    flags,
    start,
  }),
);
