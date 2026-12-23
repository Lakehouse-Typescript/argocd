/** Manifests of Kubernetes objects as text. */
import type { ResourceDiff } from '../../api/types.ts';
import { isObject, type JsonObject, own, parseJson } from '../../json/index.ts';
import { stringifyYaml } from '../../yaml/index.ts';

/** What to leave out of a manifest. */
export interface ManifestOptions {
  /** Shows who has set which field, which is long and rarely read. */
  hasManagedFields?: boolean;
}

/** Reads a manifest as the API server sends it: JSON in a string. `null` and nothing are a missing object. */
export function readManifest(json: string | undefined): JsonObject | undefined {
  if (!json || json === 'null') return undefined;
  const value = parseJson(json);
  return isObject(value) ? value : undefined;
}

/** An object as YAML. A missing object is an empty text. */
export function manifestText(object: JsonObject | undefined, options: ManifestOptions = {}): string {
  if (!object) return '';
  return stringifyYaml(options.hasManagedFields ? object : withoutManagedFields(object));
}

/** A copy without `metadata.managedFields`. */
export function withoutManagedFields(object: JsonObject): JsonObject {
  const metadata = own(object, 'metadata');
  if (!isObject(metadata) || !Object.hasOwn(metadata, 'managedFields')) return object;
  const { managedFields: _, ...rest } = metadata;
  return { ...object, metadata: rest };
}

/** The live state of a resource and what a sync would make of it, both without what does not count as a difference. */
export function comparedManifests(
  { normalizedLiveState, predictedLiveState }: ResourceDiff,
  options: ManifestOptions = {},
): { before: string; after: string } {
  return {
    before: manifestText(readManifest(normalizedLiveState), options),
    after: manifestText(readManifest(predictedLiveState), options),
  };
}
