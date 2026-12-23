/**
 * Argo CD in TypeScript.
 *
 * {@link ArgoCd} runs all of Argo CD in this process, and {@link ArgoCdClient} calls the API of any Argo CD server. Every
 * error is an {@link ArgoError} with a stable `code`.
 *
 * @packageDocumentation
 */
export type * from './api/types.ts';
export { type ApplicationSetSettings, ArgoCd, type ArgoCdOptions } from './argo-cd.ts';
export {
  type ApplicationName,
  ArgoCdClient,
  type ArgoCdClientOptions,
  type WaitForApplicationOptions,
} from './client.ts';
export type { ClusterConnection } from './cluster/config.ts';
export type { ControllerTuning } from './controller/controller.ts';
export { ArgoError, type ArgoErrorCode, isArgoError } from './errors.ts';
export { createLogger, type LogFields, type Logger, type LoggerOptions, type LogLevel } from './log.ts';
export { type CallOptions, type messages, RpcError, Status, type StatusDetail } from './rpc/index.ts';
export { ARGO_CD_VERSION, VERSION } from './version.ts';
