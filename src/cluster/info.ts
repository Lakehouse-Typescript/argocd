/** What the cluster cache keeps about each object besides its identity: the details that a resource tree shows. */
import { hash } from 'node:crypto';
import type { InfoItem, ResourceNetworkingInfo } from '../api/types.ts';
import type { Normalizer } from '../diff/ignore.ts';
import type { HealthStatus } from '../health/index.ts';
import { cloneJson, getNumber, stringifyJson } from '../json/index.ts';
import { annotationOf, gvkOf, type KubernetesObject, labelOf } from '../kube/types.ts';
import { networkingInfoOf } from './networking-info.ts';
import { infoItem, type NodeInfo, nodeInfoOf, type PodInfo, summarizePod } from './pod-info.ts';

/** Annotation with which an object that no application tracks opts in to `ignoreResourceUpdates`. */
const IGNORE_UPDATES_ANNOTATION = 'argocd.argoproj.io/ignore-resource-updates';
const MANAGED_BY_URL_ANNOTATION = 'argocd.argoproj.io/managed-by-url';
const REVISION_ANNOTATIONS = ['deployment.kubernetes.io/revision', 'rollout.argoproj.io/revision'];

/** Details of an object. */
export interface ObjectDetails {
  /** Texts to show, such as the revision or the state of a pod. */
  info: InfoItem[] | undefined;
  /** Only for pods. */
  images: string[] | undefined;
  networkingInfo: ResourceNetworkingInfo | undefined;
  pod: PodInfo | undefined;
  node: NodeInfo | undefined;
}

/** All that the cache keeps about an object. */
export interface ResourceInfo extends ObjectDetails {
  /** Instance name of the application that tracks the object. Empty for objects that have an owner. */
  appName: string;
  health: HealthStatus | undefined;
  /** Hash of the fields that matter; `undefined` when every update matters. */
  manifestHash: string | undefined;
}

/** Collects the details of an object. `customLabels` are labels whose value is shown. */
export function detailsOf(object: object, customLabels: readonly string[] = []): ObjectDetails {
  const { group, kind } = gvkOf(object);
  const info: InfoItem[] = [];
  const revision = revisionOf(object);
  if (revision > 0n) info.push(infoItem('Revision', `Rev:${revision}`));
  for (const name of customLabels) {
    const value = labelOf(object, name);
    if (value !== undefined) info.push(infoItem(name, value));
  }
  if (group === 'argoproj.io' && kind === 'Application') {
    const value = annotationOf(object, MANAGED_BY_URL_ANNOTATION);
    if (value !== undefined) info.push(infoItem('managed-by-url', value));
  }
  const pod = group === '' && kind === 'Pod' ? summarizePod(object) : undefined;
  if (pod) info.push(...pod.info);
  return {
    info: info.length === 0 ? undefined : info,
    images: pod?.images,
    networkingInfo: networkingInfoOf(object),
    pod: pod?.pod,
    node: group === '' && kind === 'Node' ? nodeInfoOf(object) : undefined,
  };
}

/** The revision of a workload or of a ControllerRevision, 0 for everything else. */
function revisionOf(object: object): bigint {
  const text = REVISION_ANNOTATIONS.map((name) => annotationOf(object, name)).find((it) => it !== undefined);
  if (text !== undefined) return /^[+-]?\d{1,18}$/.test(text) ? BigInt(text) : 0n;
  const revision = getNumber(object, 'revision') ?? 0;
  return Number.isInteger(revision) ? BigInt(revision) : 0n;
}

/**
 * Whether updates of an object may be ignored when nothing that matters changed. Hashing every object would cost too
 * much, so only those of applications, applications themselves and objects with the annotation are looked at.
 */
export function mayIgnoreUpdates(object: object, appName: string): boolean {
  if (appName !== '') return true;
  const { group, kind } = gvkOf(object);
  if (group === 'argoproj.io' && kind === 'Application') return true;
  const annotation = annotationOf(object, IGNORE_UPDATES_ANNOTATION) ?? '';
  return ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(annotation);
}

/** Hash of an object without the fields that `normalize` removes. */
export const manifestHash = (object: KubernetesObject, normalize: Normalizer): string =>
  hash('sha1', stringifyJson(normalize(cloneJson(object))), 'base64');

/** True when an update changed neither the health nor any field that matters. */
export function isIrrelevantUpdate(before: ResourceInfo, after: ResourceInfo): boolean {
  return (
    before.health?.status === after.health?.status &&
    before.manifestHash !== undefined &&
    before.manifestHash === after.manifestHash
  );
}
