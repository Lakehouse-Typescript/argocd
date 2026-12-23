/** The flags of `kubectl`. */
import { bool, text, texts } from './parser/flags.ts';

/**
 * The flags of `kubectl` for commands that talk to an API server of Argo CD and only need the cluster for `--core` and
 * port forwarding. Those that have the same name as a flag of Argo CD are missing.
 */
export const clientKubeFlags = {
  kubeconfig: text({ usage: 'Path to a kube config. Only required if out-of-cluster' }),
  'insecure-skip-tls-verify': bool({
    usage:
      "If true, the server's certificate will not be checked for validity. This will make your HTTPS connections insecure",
  }),
  'proxy-url': text({ usage: 'If provided, this URL will be used to connect via proxy' }),
  token: text({ usage: 'Bearer token for authentication to the API server' }),
  username: text({ usage: 'Username for basic authentication to the API server' }),
  password: text({ usage: 'Password for basic authentication to the API server' }),
  cluster: text({ usage: 'The name of the kubeconfig cluster to use' }),
  user: text({ usage: 'The name of the kubeconfig user to use' }),
  context: text({ usage: 'The name of the kubeconfig context to use' }),
  namespace: text({ short: 'n', usage: 'If present, the namespace scope for this CLI request' }),
  'request-timeout': text({
    usage:
      "The length of time to wait before giving up on a single server request. Non-zero values should contain a corresponding time unit (e.g. 1s, 2m, 3h). A value of zero means don't timeout requests.",
    default: '0',
  }),
};

/** The flags of `kubectl` that choose a cluster and a user. */
export const kubeFlags = {
  ...clientKubeFlags,
  server: text({ usage: 'The address and port of the Kubernetes API server' }),
  'certificate-authority': text({ usage: 'Path to a cert file for the certificate authority' }),
  'client-certificate': text({ usage: 'Path to a client certificate file for TLS' }),
  'client-key': text({ usage: 'Path to a client key file for TLS' }),
  'tls-server-name': text({
    usage:
      'If provided, this name will be used to validate server certificate. If this is not provided, hostname used to contact the server is used.',
  }),
  'disable-compression': bool({
    usage: 'If true, opt-out of response compression for all requests to the server',
  }),
  as: text({ usage: 'Username to impersonate for the operation' }),
  'as-uid': text({ usage: 'UID to impersonate for the operation' }),
  'as-group': texts({
    usage: 'Group to impersonate for the operation, this flag can be repeated to specify multiple groups.',
  }),
};
