/** Turn rendered resources into the JSON documents accepted by a local sync. */
import { ArgoError } from '../errors.ts';
import { isObject, type JsonObject, stringifyJson } from '../json/index.ts';
import { isCrd } from '../kube/types.ts';
import { wrapCause } from '../settings/status-error.ts';
import { LABEL_KEY_APP_INSTANCE, setAppInstance } from '../tracking/index.ts';
import { readManifests } from './manifests.ts';
import type { ManifestRequest } from './types.ts';

/** Use the tracking settings of the Argo CD installation that will sync the rendered files. */
export interface SyncManifestOptions {
  /** Application instance name. */
  readonly appName: string;
  /** Destination namespace used to track resources that omit metadata.namespace. */
  readonly namespace: string;
  /** Defaults to annotation tracking. */
  readonly trackingMethod?: 'annotation' | 'annotation+label' | 'label';
  /** Defaults to app.kubernetes.io/instance. */
  readonly appLabelKey?: string;
  /** Distinguishes installations that share a cluster. */
  readonly installationID?: string;
}

/**
 * Prepare the manifests field of an applications.sync request from rendered YAML or JSON.
 * Files and list items keep their input order. Use one string per file or one multi-document stream.
 */
export function prepareSyncManifests(
  rendered: string | readonly string[],
  options: SyncManifestOptions,
): string[] {
  const request = { appLabelKey: LABEL_KEY_APP_INSTANCE, trackingMethod: 'annotation', ...options };
  const manifests: string[] = [];
  for (const file of typeof rendered === 'string' ? [rendered] : rendered) {
    encodeManifests(readManifests(file), request, manifests);
  }
  return manifests;
}

type ManifestTracking = Pick<
  ManifestRequest,
  'appName' | 'namespace' | 'trackingMethod' | 'appLabelKey' | 'installationID'
>;

/** Keep list expansion, tracking and wire encoding identical for the repo server and local renders. */
export function encodeManifests(
  objects: readonly JsonObject[],
  request: ManifestTracking,
  manifests: string[] = [],
): string[] {
  for (const object of objects) {
    for (const resource of expandList(object)) manifests.push(stringifyJson(tracked(resource, request)));
  }
  return manifests;
}

/** The items of a list; a list without items has none. */
function expandList(object: JsonObject): JsonObject[] {
  const { items } = object;
  if (Array.isArray(items)) {
    return items.map((item: unknown) => {
      if (isObject(item)) return item;
      throw new ArgoError(
        'MANIFEST_GENERATION_FAILED',
        'items member is not an object: map[string]interface {}',
      );
    });
  }
  const isNullList = items === null && !('spec' in object) && !('status' in object);
  return isNullList ? [] : [object];
}

function tracked(object: JsonObject, request: ManifestTracking): JsonObject {
  const { appLabelKey: labelKey, appName, namespace = '', trackingMethod = '', installationID } = request;
  if (!labelKey || !appName || isCrd(object)) return object;
  try {
    return setAppInstance(object, {
      labelKey,
      appName,
      namespace,
      trackingMethod,
      ...(installationID === undefined ? {} : { installationId: installationID }),
    });
  } catch (error) {
    throw wrapCause('failed to set app instance tracking info on manifest', error);
  }
}
