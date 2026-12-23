/** Annotations that control how a resource is synced: hooks, waves and sync options. */
import type { HookType, SyncPhase } from '../api/types.ts';
import { annotationOf } from '../kube/types.ts';

/** Annotation with a comma-separated list of sync options. */
export const SYNC_OPTIONS_ANNOTATION = 'argocd.argoproj.io/sync-options';
/** Annotation with the number of the wave in which a resource is applied. */
export const SYNC_WAVE_ANNOTATION = 'argocd.argoproj.io/sync-wave';
/** Annotation that turns a resource into a hook. */
export const HOOK_ANNOTATION = 'argocd.argoproj.io/hook';
/** Annotation that says when a hook is deleted. */
export const HOOK_DELETE_POLICY_ANNOTATION = 'argocd.argoproj.io/hook-delete-policy';
/** Annotation that approves deletions which need a confirmation. */
export const DELETION_APPROVED_ANNOTATION = 'argocd.argoproj.io/deletion-approved';
/** Annotation that makes a pod which does not restart count as a long-running one. */
export const IGNORE_RESTART_POLICY_ANNOTATION = 'argocd.argoproj.io/ignore-restart-policy';
/** Finalizer that keeps a hook until its phase is over. */
export const HOOK_FINALIZER = 'argocd.argoproj.io/hook-finalizer';

const HELM_HOOK_ANNOTATION = 'helm.sh/hook';

/** When a finished hook is deleted. */
export type HookDeletePolicy = 'HookSucceeded' | 'HookFailed' | 'BeforeHookCreation';

const HOOK_TYPES = new Set<string>(['PreSync', 'Sync', 'PostSync', 'SyncFail', 'Skip'] satisfies HookType[]);
const HELM_HOOK_TYPES = new Map<string, HookType>([
  ['pre-install', 'PreSync'],
  ['pre-upgrade', 'PreSync'],
  ['post-upgrade', 'PostSync'],
  ['post-install', 'PostSync'],
]);
const DELETE_POLICIES = new Set<string>([
  'HookSucceeded',
  'HookFailed',
  'BeforeHookCreation',
] satisfies HookDeletePolicy[]);
const HELM_DELETE_POLICIES = new Map<string, HookDeletePolicy>([
  ['before-hook-creation', 'BeforeHookCreation'],
  ['hook-succeeded', 'HookSucceeded'],
  ['hook-failed', 'HookFailed'],
]);

/** The distinct values of a comma-separated annotation. */
export function annotationValues(object: unknown, annotation: string): string[] {
  const values = (annotationOf(object, annotation) ?? '').split(',').map((value) => value.trim());
  return [...new Set(values)].filter((value) => value !== '');
}

/** True when the sync options annotation holds exactly `option`, such as `Replace=true`. */
export const hasSyncOption = (object: unknown, option: string): boolean =>
  annotationValues(object, SYNC_OPTIONS_ANNOTATION).includes(option);

/** The value of a `key=value` sync option of an object, such as `confirm` for `Prune=confirm`. */
export function syncOptionValue(object: unknown, key: string): string | undefined {
  const prefix = `${key}=`;
  return annotationValues(object, SYNC_OPTIONS_ANNOTATION)
    .find((option) => option.startsWith(prefix))
    ?.slice(prefix.length);
}

/** The hook types of an object. Helm's annotation only counts when there is no Argo CD one. */
export function hookTypes(object: unknown): HookType[] {
  const types = annotationValues(object, HOOK_ANNOTATION).filter((type) =>
    HOOK_TYPES.has(type),
  ) as HookType[];
  if (types.length > 0) return types;
  return annotationValues(object, HELM_HOOK_ANNOTATION).flatMap((type) => HELM_HOOK_TYPES.get(type) ?? []);
}

/** True when the object asks to be left out of syncs. */
export function isSkipped(object: unknown): boolean {
  const types = hookTypes(object);
  return types.length === 1 && types[0] === 'Skip';
}

/** True when the object is a hook rather than a part of the application. */
export function isHook(object: unknown): boolean {
  if (annotationOf(object, HOOK_ANNOTATION) !== undefined) return !isSkipped(object);
  const helmHook = annotationOf(object, HELM_HOOK_ANNOTATION);
  // Helm 2 marked custom resource definitions as hooks, which they are not.
  return helmHook !== undefined && helmHook !== 'crd-install';
}

/** True for hooks of a type that Argo CD does not run, such as Helm's test hooks. */
export const isIgnored = (object: unknown): boolean => isHook(object) && hookTypes(object).length === 0;

/** The phases of a sync in which an object is applied. */
export function syncPhases(object: unknown): SyncPhase[] {
  if (isSkipped(object)) return [];
  if (!isHook(object)) return ['Sync'];
  return [...new Set(hookTypes(object).filter((type) => type !== 'Skip'))];
}

/** When a hook is deleted; before it is created again unless it says otherwise. */
export function hookDeletePolicies(object: unknown): HookDeletePolicy[] {
  const policies = [
    ...(annotationValues(object, HOOK_DELETE_POLICY_ANNOTATION).filter((policy) =>
      DELETE_POLICIES.has(policy),
    ) as HookDeletePolicy[]),
    ...annotationValues(object, 'helm.sh/hook-delete-policy').flatMap(
      (policy) => HELM_DELETE_POLICIES.get(policy) ?? [],
    ),
  ];
  return policies.length > 0 ? policies : ['BeforeHookCreation'];
}

function parseInteger(text: string | undefined): number | undefined {
  if (text === undefined || !/^[+-]?\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** The wave of an object, taken from Helm's hook weight if Argo CD's annotation is missing. */
export const syncWave = (object: unknown): number =>
  parseInteger(annotationOf(object, SYNC_WAVE_ANNOTATION)) ??
  parseInteger(annotationOf(object, 'helm.sh/hook-weight')) ??
  0;
