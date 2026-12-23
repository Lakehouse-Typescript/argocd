/** What the commands need from the API server when it runs in the same process: `--core` and `admin dashboard`. */
import type { ClusterConnection } from '../cluster/config.ts';
import type { Logger } from '../log.ts';

/** How to run an API server for one user, without logins, against the cluster of a kubeconfig. */
export interface LocalServerOptions {
  /** Address to listen on. */
  readonly address: string;
  /** Port to listen on; 0 for any that is free. */
  readonly port: number;
  readonly connection: ClusterConnection;
  /** Namespace of Argo CD. */
  readonly namespace: string;
  /** Values of the label `app.kubernetes.io/name` of the pods to which ports are forwarded. */
  readonly names: { readonly redis: string; readonly redisHaProxy: string; readonly repoServer: string };
  readonly redisCompression: string;
  readonly logger: Logger;
  readonly signal: AbortSignal;
}

/** An API server that has answered its first request. */
export interface LocalServer extends AsyncDisposable {
  /** `host:port` without encryption. */
  readonly address: string;
}

/** Starts an API server and waits until it is ready. */
export type StartServer = (options: LocalServerOptions) => Promise<LocalServer>;
