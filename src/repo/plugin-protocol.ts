/** What plugin servers and their clients have in common. */
import { type Environment, numberFromEnv } from '../git/env.ts';

/** Where the plugins of an installation have their sockets, from `ARGOCD_PLUGINSOCKFILEPATH`. */
export const pluginSocketsFromEnv = (env: Environment = process.env): string =>
  env['ARGOCD_PLUGINSOCKFILEPATH'] || '/home/argocd/cmp-server/plugins';

/** Longest message in both directions in bytes, from `ARGOCD_GRPC_MAX_SIZE_MB`. */
export const maxMessageSize = (env: Environment = process.env): number =>
  numberFromEnv(env, 'ARGOCD_GRPC_MAX_SIZE_MB', 100, 0, 2 ** 31 - 1) * 1024 * 1024;

/** The gRPC service of plugins. */
export const PLUGIN_SERVICE = 'plugin.ConfigManagementPluginService';
