/** The flags that every command has. */
import type { Defaults } from './defaults.ts';
import { configDirectory, promptsEnabled } from './local-config.ts';
import { bool, type FlagValues, int, text, textList } from './parser/flags.ts';

/** A name that installations can change, for example with the Helm chart. */
const nameFlag = (defaults: Defaults, variable: string, fallback: string, what: string, owner: string) =>
  text({
    usage: `Name of the ${what}; set this or the ${variable} environment variable when the ${owner} name label differs from the default, for example when installing via the Helm chart`,
    default: defaults.variable(variable, fallback),
  });

const GRPC_WEB =
  'Enables gRPC-web protocol. Useful if Argo CD server is behind proxy which does not support HTTP2.';

/** Their definitions. The defaults come from the environment and from the local configuration. */
export function globalFlags(defaults: Defaults) {
  const configPath = defaults.text('config', `${configDirectory(defaults.env)}/config`);
  const prompts = defaults.text('prompts-enabled');
  return {
    config: text({ usage: 'Path to Argo CD config', default: configPath }),
    server: text({
      usage: 'Argo CD server address',
      default: defaults.text('server', defaults.variable('ARGOCD_SERVER')),
    }),
    plaintext: bool({ usage: 'Disable TLS', default: defaults.bool('plaintext') }),
    insecure: bool({
      usage: 'Skip server certificate and domain verification',
      default: defaults.bool('insecure'),
    }),
    'server-crt': text({ usage: 'Server certificate file', default: defaults.text('server-crt') }),
    'client-crt': text({ usage: 'Client certificate file', default: defaults.text('client-crt') }),
    'client-crt-key': text({
      usage: 'Client certificate key file',
      default: defaults.text('client-crt-key'),
    }),
    'auth-token': text({
      usage: 'Authentication token; set this or the ARGOCD_AUTH_TOKEN environment variable',
      default: defaults.text('auth-token', defaults.variable('ARGOCD_AUTH_TOKEN')),
      isSecret: true,
    }),
    'grpc-web': bool({ usage: GRPC_WEB, default: defaults.bool('grpc-web') }),
    'grpc-web-root-path': text({
      usage: `${GRPC_WEB} Set web root.`,
      default: defaults.text('grpc-web-root-path'),
    }),
    logformat: text({
      usage: 'Set the logging format. One of: json|text',
      default: defaults.text('logformat', 'json'),
    }),
    loglevel: text({
      usage: 'Set the logging level. One of: debug|info|warn|error',
      default: defaults.text('loglevel', 'info'),
    }),
    header: textList({
      short: 'H',
      usage:
        'Sets additional header to all requests made by Argo CD CLI. (Can be repeated multiple times to add multiple headers, also supports comma separated headers)',
      default: defaults.textList('header'),
      isSecret: true,
    }),
    'port-forward': bool({
      usage: 'Connect to a random argocd-server port using port forwarding',
      default: defaults.bool('port-forward'),
    }),
    'port-forward-namespace': text({
      usage: 'Namespace name which should be used for port forwarding',
      default: defaults.text('port-forward-namespace'),
    }),
    'http-retry-max': int({
      usage: 'Maximum number of retries to establish http connection to Argo CD server',
      default: defaults.int('http-retry-max'),
    }),
    core: bool({
      usage: 'If set to true then CLI talks directly to Kubernetes instead of talking to Argo CD API server',
      default: defaults.bool('core'),
    }),
    'argocd-context': text({ usage: 'The name of the Argo-CD server context to use' }),
    'server-name': nameFlag(
      defaults,
      'ARGOCD_SERVER_NAME',
      'argocd-server',
      'Argo CD API server',
      "server's",
    ),
    'controller-name': nameFlag(
      defaults,
      'ARGOCD_APPLICATION_CONTROLLER_NAME',
      'argocd-application-controller',
      'Argo CD Application controller',
      "controller's",
    ),
    'redis-haproxy-name': nameFlag(
      defaults,
      'ARGOCD_REDIS_HAPROXY_NAME',
      'argocd-redis-ha-haproxy',
      'Redis HA Proxy',
      "HA Proxy's",
    ),
    'redis-name': nameFlag(defaults, 'ARGOCD_REDIS_NAME', 'argocd-redis', 'Redis deployment', "Redis's"),
    'repo-server-name': nameFlag(
      defaults,
      'ARGOCD_REPO_SERVER_NAME',
      'argocd-repo-server',
      'Argo CD Repo server',
      "server's",
    ),
    'redis-compress': text({
      usage:
        'Enable this if the application controller is configured with redis compression enabled. (possible values: gzip, none)',
      default: defaults.variable('REDIS_COMPRESSION', 'gzip'),
    }),
    'prompts-enabled': bool({
      usage:
        'Force optional interactive prompts to be enabled or disabled, overriding local configuration. If not specified, the local configuration value will be used, which is false by default.',
      default: prompts === '' ? promptsEnabled(configPath) : prompts === 'true',
    }),
    'kube-context': text({ usage: 'Directs the command to the given kube-context' }),
  };
}

/** The values of the flags that every command has. */
export type GlobalOptions = FlagValues<ReturnType<typeof globalFlags>>;
