/** Hooks around the deletion of an application. The sync engine knows nothing about them. */
import type { KubernetesObject } from '../kube/types.ts';
import { annotationValues, HOOK_ANNOTATION, hookTypes, isHook } from '../sync/annotations.ts';

/** Whether a hook runs before or after the resources of an application are deleted. */
export type DeletionHookType = 'PreDelete' | 'PostDelete';

const HELM_HOOKS: Record<DeletionHookType, string> = { PreDelete: 'pre-delete', PostDelete: 'post-delete' };

/** True for hooks that run when the application is deleted. Such an object may be a hook of a sync as well. */
export const isDeletionHook = (object: unknown, type: DeletionHookType): boolean =>
  annotationValues(object, HOOK_ANNOTATION).includes(type) ||
  annotationValues(object, 'helm.sh/hook').includes(HELM_HOOKS[type]);

/** True for hooks of syncs and of deletions. */
export const isAnyHook = (object: unknown): boolean =>
  isHook(object) || isDeletionHook(object, 'PreDelete') || isDeletionHook(object, 'PostDelete');

const isSyncHook = (object: unknown): boolean => hookTypes(object).some((type) => type !== 'Skip');

/** What a sync has to apply, and which hooks the deletion of the application will run. */
export interface SyncTargets {
  targets: KubernetesObject[];
  hasPreDeleteHooks: boolean;
  hasPostDeleteHooks: boolean;
}

/** Takes the hooks out that only run at deletion. */
export function withoutDeletionHooks(objects: readonly KubernetesObject[]): SyncTargets {
  const result: SyncTargets = { targets: [], hasPreDeleteHooks: false, hasPostDeleteHooks: false };
  for (const object of objects) {
    const isOnlyForDeletion = !isSyncHook(object);
    if (isDeletionHook(object, 'PreDelete')) {
      result.hasPreDeleteHooks = true;
      if (isOnlyForDeletion) continue;
    }
    if (isDeletionHook(object, 'PostDelete')) {
      result.hasPostDeleteHooks = true;
      if (isOnlyForDeletion) continue;
    }
    result.targets.push(object);
  }
  return result;
}
