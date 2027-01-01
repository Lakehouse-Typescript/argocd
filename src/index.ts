/**
 * Argo CD in TypeScript.
 *
 * {@link ArgoCd} runs all of Argo CD in this process, and {@link ArgoCdClient} calls the API of any Argo CD server. Every
 * error is an {@link ArgoError} with a stable `code`.
 *
 * @packageDocumentation
 */

export { type ApplicationSetSettings, ArgoCd, type ArgoCdOptions } from './argo-cd.ts';
export * from './client-api.ts';

export type { ClusterConnection, Impersonation, InteractiveMode } from './cluster/config.ts';
export type { ControllerTuning } from './controller/controller.ts';

export { createLogger, type LogFields, type Logger, type LoggerOptions, type LogLevel } from './log.ts';

export { ARGO_CD_VERSION, VERSION } from './version.ts';
export type { ApplicationSetControllerOptions } from './applicationset/controller/controller.ts';
export type { SelfHealBackoff } from './controller/auto-sync.ts';
export type { QueueLimits } from './controller/work-queue.ts';
export type { ClusterCacheSettings } from './cluster/cache-settings.ts';
export type { KubeClientOptions } from './cluster/client.ts';
