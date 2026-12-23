/** Groups of flags that several server programs have. Defaults come from environment variables, as in the original. */
import {
  bool,
  duration,
  type Flag,
  type FlagOptions,
  type Flags,
  type FlagType,
  type FlagValues,
  int,
  text,
  textList,
  textMap,
  texts,
} from '../cli/parser/flags.ts';
import type { EnvironmentReader } from '../env.ts';
import { ArgoError } from '../errors.ts';
import { formatFloat, numberError, parseFloat64 } from '../gotemplate/strconv.ts';

const printNumber = (value: number): string => formatFloat(value, 'g', -1);

function readNumber(value: string): number {
  const { value: number, error } = parseFloat64(value);
  if (error !== undefined) throw new ArgoError('INVALID_ARGUMENT', numberError('ParseFloat', value, error));
  return number;
}

const NUMBER: FlagType<number> = { name: 'float64', read: readNumber, print: printNumber };

/** A number that need not be whole. */
export const number = (options: FlagOptions<number>): Flag<number> => ({
  default: 0,
  ...options,
  type: NUMBER,
});

/** A rate from a flag whose default, the largest number, stands for no limit. */
export const rateLimit = (value: number): number =>
  value === Number.MAX_VALUE ? Number.POSITIVE_INFINITY : value;

/** A number between two others. */
const share = (options: FlagOptions<number>): Flag<number> => ({
  default: 0,
  ...options,
  type: {
    name: 'float',
    read(value) {
      const result = readNumber(value);
      if (result >= 0 && result <= 1) return result;
      throw new ArgoError('INVALID_ARGUMENT', `${value} is out of range [0, 1]`);
    },
    print: printNumber,
  },
});

const NANOSECONDS = 1e6;

/** The default of a flag with a duration, from milliseconds. */
export const nanoseconds = (milliseconds: number): bigint => BigInt(Math.round(milliseconds * NANOSECONDS));

/** The value of a flag with a duration in milliseconds. */
export const milliseconds = (value: bigint): number => Number(value) / NANOSECONDS;

/** A duration with a default from the environment. */
export const durationFrom = (
  read: EnvironmentReader,
  variable: string,
  fallbackMs: number,
  usage: string,
  maximumMs?: number,
): Flag<bigint> =>
  duration({ usage, default: nanoseconds(read.duration(variable, fallbackMs, 0, maximumMs)) });

/** Whole seconds with a default from a duration in the environment. */
export const secondsFrom = (
  read: EnvironmentReader,
  variable: string,
  fallback: number,
  usage: string,
): Flag<number> => int({ usage, default: Math.floor(read.duration(variable, fallback * 1000) / 1000) });

/** Something that is off by default. */
export const switchFrom = (read: EnvironmentReader, variable: string, usage: string): Flag<boolean> =>
  bool({ usage, default: read.boolean(variable, false) });

/** The format and the level of the log. */
export const logFlags = (
  read: EnvironmentReader,
  prefix: string,
  levels = 'debug|info|warn|error',
  levelVariable = `${prefix}_LOGLEVEL`,
) => ({
  logformat: text({
    usage: 'Set the logging format. One of: json|text',
    default: read.text(`${prefix}_LOGFORMAT`, 'json'),
  }),
  loglevel: text({
    usage: `Set the logging level. One of: ${levels}`,
    default: read.text(levelVariable, 'info'),
  }),
});

/** Where to send traces. */
export const tracingFlags = (read: EnvironmentReader, prefix: string) => ({
  'otlp-address': text({
    usage: 'OpenTelemetry collector address to send traces to',
    default: read.text(`${prefix}_OTLP_ADDRESS`),
  }),
  'otlp-insecure': bool({
    usage: 'OpenTelemetry collector insecure mode',
    default: read.boolean(`${prefix}_OTLP_INSECURE`, true),
  }),
  'otlp-headers': textMap({
    usage:
      'List of OpenTelemetry collector extra headers sent with traces, headers are comma-separated key-value pairs(e.g. key1=value1,key2=value2)',
    default: read.pairs(`${prefix}_OTLP_HEADERS`),
  }),
  'otlp-attrs': textList({
    usage:
      'List of OpenTelemetry collector extra attrs when send traces, each attribute is separated by a colon(e.g. key:value)',
    default: [...read.list(`${prefix}_OTLP_ATTRS`)],
  }),
  'otlp-sample-ratio': share({
    usage:
      'Fraction of traces to sample, from 0.0 (none) to 1.0 (all). Parent-based, so downstream services honor the upstream sampling decision',
    default: read.number(`${prefix}_OTLP_SAMPLE_RATIO`, 1, 0, 1),
  }),
});

/** Versions and ciphers of a server with TLS. */
export const serverTlsFlags = (read: EnvironmentReader) => ({
  tlsminversion: text({
    usage: 'The minimum SSL/TLS version that is acceptable (one of: 1.0|1.1|1.2|1.3)',
    default: read.text('ARGOCD_TLS_MIN_VERSION', '1.2'),
  }),
  tlsmaxversion: text({
    usage: 'The maximum SSL/TLS version that is acceptable (one of: 1.0|1.1|1.2|1.3)',
    default: read.text('ARGOCD_TLS_MAX_VERSION', '1.3'),
  }),
  tlsciphers: text({
    usage:
      "The list of acceptable ciphers to be used when establishing TLS connections. Use 'list' to list available ciphers.",
    default: read.text('ARGOCD_TLS_CIPHERS', 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384'),
  }),
  tlscurvepreferences: text({
    usage:
      'Colon-separated list of TLS curve preferences to be used when establishing TLS connections (e.g. X25519:CurveP256).',
    default: read.text('ARGOCD_TLS_CURVE_PREFERENCES'),
  }),
});

const MTLS_DIRECTORY = '/app/config/reposerver/mtls';
const SKIPPED = 'mTLS client cert is skipped if the file does not exist.';

/** Certificates for connections to the repo server. */
export const repoServerTlsFlags = (read: EnvironmentReader, component: string) => {
  const variable = (name: string): string => `ARGOCD_${component}_REPO_SERVER_${name}`;
  return {
    'repo-server-ca-cert-path': text({
      usage: 'Path to the repo-server CA certificate file',
      default: read.text(variable('CA_CERT_PATH')),
    }),
    'repo-server-client-cert-path': text({
      usage: `Path to the client certificate file for mTLS. Defaults to the auto-mounted Secret path; ${SKIPPED}`,
      default: read.text(variable('CLIENT_CERT_PATH'), `${MTLS_DIRECTORY}/client.crt`),
    }),
    'repo-server-client-cert-key-path': text({
      usage: `Path to the client certificate key file for mTLS. Defaults to the auto-mounted Secret path; ${SKIPPED}`,
      default: read.text(variable('CLIENT_CERT_KEY_PATH'), `${MTLS_DIRECTORY}/client.key`),
    }),
  };
};

/** What the usage of the flags for the repo server says, which differs between the programs. */
export interface RepoServerUsages {
  readonly address: string;
  readonly plaintext: string;
  readonly strictTls: string;
}

/** How to connect to the repo server. */
export const repoServerFlags = (
  read: EnvironmentReader,
  component: string,
  usages: RepoServerUsages,
  timeoutSeconds = 60,
) => {
  const variable = (name: string): string => `ARGOCD_${component}_REPO_SERVER_${name}`;
  return {
    'repo-server': text({
      usage: usages.address,
      default: read.text(`ARGOCD_${component}_REPO_SERVER`, 'argocd-repo-server:8081'),
    }),
    'repo-server-timeout-seconds': int({
      usage: 'Repo server RPC call timeout seconds.',
      default: read.integer(variable('TIMEOUT_SECONDS'), timeoutSeconds, 0, Number.MAX_SAFE_INTEGER),
    }),
    'repo-server-plaintext': switchFrom(read, variable('PLAINTEXT'), usages.plaintext),
    'repo-server-strict-tls': bool({
      usage: usages.strictTls,
      default: read.boolean(variable('STRICT_TLS'), false),
      deprecated: 'use --repo-server-ca-cert-path instead',
    }),
    ...repoServerTlsFlags(read, component),
  };
};

/** The values of {@link repoServerFlags}. */
export type RepoServerOptions = FlagValues<ReturnType<typeof repoServerFlags>>;

/** Which Kubernetes events a program writes. */
export const eventFlags = (read: EnvironmentReader) => ({
  'enable-k8s-event': textList({
    usage:
      'Enable ArgoCD to use k8s event. For disabling all events, set the value as `none`. (e.g --enable-k8s-event=none), For enabling specific events, set the value as `event reason`. (e.g --enable-k8s-event=StatusRefreshed,ResourceCreated)',
    default: [...read.list('ARGOCD_ENABLE_K8S_EVENT', ['all'])],
  }),
});

/** How to connect to Redis. `prefix` belongs to the variables of a second set of flags. */
export const redisFlags = (read: EnvironmentReader, prefix = '') => ({
  redis: text({
    usage: 'Redis server hostname and port (e.g. argocd-redis:6379). ',
    default: read.text(`${prefix}REDIS_SERVER`),
  }),
  redisdb: int({ usage: 'Redis database.', default: read.integer(`${prefix}REDISDB`, 0) }),
  sentinel: texts({
    usage: 'Redis sentinel hostname and port (e.g. argocd-redis-ha-announce-0:6379). ',
    default: [...read.list(`${prefix}REDIS_SENTINEL_HOSTS`)],
  }),
  sentinelmaster: text({
    usage: 'Redis sentinel master group name.',
    default: read.text(`${prefix}REDIS_SENTINEL_MASTER`, 'master'),
  }),
  'default-cache-expiration': durationFrom(
    read,
    'ARGOCD_DEFAULT_CACHE_EXPIRATION',
    86_400_000,
    'Cache expiration default',
  ),
  'redis-use-tls': bool({ usage: 'Use TLS when connecting to Redis. ' }),
  'redis-client-certificate': text({
    usage: 'Path to Redis client certificate (e.g. /etc/certs/redis/client.crt).',
  }),
  'redis-client-key': text({
    usage: 'Path to Redis client key (e.g. /etc/certs/redis/client.crt).',
  }),
  'redis-insecure-skip-tls-verify': bool({ usage: 'Skip Redis server certificate validation.' }),
  'redis-ca-certificate': text({
    usage:
      'Path to Redis server CA certificate (e.g. /etc/certs/redis/ca.crt). If not specified, system trusted CAs will be used for server certificate validation.',
  }),
  'redis-compress': text({
    usage:
      'Enable compression for data sent to Redis with the required compression algorithm. (possible values: gzip, none)',
    default: read.text(`${prefix}REDIS_COMPRESSION`, 'gzip'),
  }),
});

/** The values of {@link redisFlags}. */
export type RedisOptions = FlagValues<ReturnType<typeof redisFlags>>;

/** How long the state of applications is kept. */
export const appStateFlags = (read: EnvironmentReader) => ({
  'app-state-cache-expiration': durationFrom(
    read,
    'ARGOCD_APP_STATE_CACHE_EXPIRATION',
    3_600_000,
    'Cache expiration for app state',
    36_000_000,
  ),
});

/** How long results of the repo server are kept. */
export const repoCacheFlags = (read: EnvironmentReader) => ({
  'repo-cache-expiration': durationFrom(
    read,
    'ARGOCD_REPO_CACHE_EXPIRATION',
    86_400_000,
    'Cache expiration for repo state, incl. app lists, app details, manifest generation, revision meta-data',
  ),
  'revision-cache-expiration': durationFrom(
    read,
    'ARGOCD_RECONCILIATION_TIMEOUT',
    180_000,
    'Cache expiration for cached revision',
  ),
  'revision-cache-lock-timeout': durationFrom(
    read,
    'ARGOCD_REVISION_CACHE_LOCK_TIMEOUT',
    10_000,
    'Cache TTL for locks to prevent duplicate requests on revisions, set to 0 to disable',
  ),
});

type Prefixed<P extends string, F> = { [N in keyof F as `${P}${N & string}`]: F[N] };

/** Puts a prefix in front of the names of flags. */
export const withPrefix = <P extends string, F extends Flags>(prefix: P, flags: F): Prefixed<P, F> =>
  Object.fromEntries(Object.entries(flags).map(([name, flag]) => [prefix + name, flag])) as Prefixed<P, F>;

/** The values of {@link redisFlags} for the cache of the repo server. */
export type RepoServerRedisOptions = Prefixed<'repo-server-', RedisOptions>;
