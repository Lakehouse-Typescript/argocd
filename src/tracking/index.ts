/**
 * Resource tracking: how a live object is linked to the application that owns it. Argo CD writes either a label or
 * the `tracking-id` annotation (or both) on every generated manifest and reads it back from the cluster.
 */
import { ArgoError } from '../errors.ts';
import { isObject, own, setOwn, sortedKeys } from '../json/index.ts';
import {
  type GroupVersionKind,
  gvkOf,
  isCrd,
  nameOf,
  namespaceOf,
  toApiVersion,
  withAnnotation,
  withLabel,
} from '../kube/types.ts';
import { describeGoValue } from './go-value.ts';

/** The label that is used when `application.instanceLabelKey` is not configured. */
export const LABEL_KEY_APP_INSTANCE = 'app.kubernetes.io/instance';
/** The label of Argo CD before v0.11; it is also written to pod templates. */
export const LABEL_KEY_LEGACY_APP_NAME = 'applications.argoproj.io/app-name';
/** The annotation that holds the tracking id. */
export const ANNOTATION_KEY_APP_INSTANCE = 'argocd.argoproj.io/tracking-id';
/** The annotation that tells apart several Argo CD installations which manage the same cluster. */
export const ANNOTATION_INSTALLATION_ID = 'argocd.argoproj.io/installation-id';

/** The values of `application.resourceTrackingMethod`; anything else behaves like `annotation`. */
export type TrackingMethod = 'annotation' | 'label' | 'annotation+label';

/** The parts of a tracking id. */
export interface AppInstanceValue {
  applicationName: string;
  group: string;
  kind: string;
  namespace: string;
  name: string;
}

/** What to write on a manifest. */
export interface TrackingOptions {
  /** The label key to use when the method writes a label. */
  labelKey: string;
  /** The application's instance name, see `Application.InstanceName` in the original. */
  appName: string;
  /** The application's destination namespace; used in the tracking id of objects without a namespace. */
  namespace: string;
  /** The configured method; an empty or unknown value means `annotation`. */
  trackingMethod: string;
  /** The configured installation id; empty when there is only one installation. */
  installationId?: string;
}

const LABEL_MAX_LENGTH = 63;
const TEMPLATED_APPS = new Set(['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet']);

/** True when the method is `label`, or empty (which older settings used for `label`). */
export const isOldTrackingMethod = (method: string): boolean => method === '' || method === 'label';

/** Formats a tracking id: `<application>:<group>/<kind>:<namespace>/<name>`. */
export const buildAppInstanceValue = (value: AppInstanceValue): string =>
  `${value.applicationName}:${value.group}/${value.kind}:${value.namespace}/${value.name}`;

/** Parses a tracking id; throws INVALID_ARGUMENT when it does not have the expected form. */
export function parseAppInstanceValue(text: string): AppInstanceValue {
  const [applicationName, resource, ...rest] = text.split(':');
  // Names of RBAC objects may contain colons: only the first two separate.
  const [group, kind, moreKind] = resource?.split('/') ?? [];
  const [namespace, name, moreName] = rest.length > 0 ? rest.join(':').split('/') : [];
  if (
    applicationName === undefined ||
    group === undefined ||
    kind === undefined ||
    namespace === undefined ||
    name === undefined ||
    moreKind !== undefined ||
    moreName !== undefined
  ) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      'wrong resource tracking format, should be <application-name>:<group>/<kind>:<namespace>/<name>',
    );
  }
  return { applicationName, group, kind, namespace, name };
}

/** The tracking id that an object of an application must have. `namespace` is the fallback of the object's own. */
export function appInstanceValueOf(object: unknown, appName: string, namespace: string): AppInstanceValue {
  const { group, kind } = gvkOf(object);
  return {
    applicationName: appName,
    group,
    kind,
    namespace: namespaceOf(object) || namespace,
    name: nameOf(object),
  };
}

/** The name of the application that owns the object, or `''` when it carries no (valid) tracking information. */
export function getAppName(
  object: unknown,
  labelKey: string,
  trackingMethod: string,
  installationId = '',
): string {
  if (trackingMethod === 'label') return readEntry(object, 'labels', labelKey) ?? '';
  return readAppInstance(object, installationId)?.applicationName ?? '';
}

/**
 * The tracking id of the object, or `undefined` when the method does not write one, the annotation is missing or
 * malformed, or the object belongs to another installation.
 */
export function getAppInstance(
  object: unknown,
  trackingMethod: string,
  installationId = '',
): AppInstanceValue | undefined {
  if (trackingMethod !== 'annotation' && trackingMethod !== 'annotation+label') return undefined;
  return readAppInstance(object, installationId);
}

/**
 * Returns a copy of the manifest that carries the tracking information. Throws INVALID_ARGUMENT when the manifest's
 * labels or annotations are not a map of strings.
 */
export function setAppInstance<T extends object>(object: T, options: TrackingOptions): T {
  const { labelKey, appName, trackingMethod } = options;
  // With labels only, the label is the application name itself: cutting it would lose the owner, so a name that is
  // too long is left for Kubernetes to reject.
  if (trackingMethod === 'label') return setAppLabel(object, labelKey, appName);
  const annotated = setAppAnnotation(object, options);
  if (trackingMethod !== 'annotation+label') return annotated;
  const label = withPrefix('failed to set app instance label', () => truncateLabel(appName));
  return setAppLabel(annotated, labelKey, label);
}

/** Returns a copy without the tracking information that `setAppInstance` writes with the default label key. */
export function removeAppInstance<T extends object>(object: T, trackingMethod: string): T {
  let result = object;
  if (trackingMethod !== 'label') {
    result = removeEntry(result, 'annotations', ANNOTATION_KEY_APP_INSTANCE);
    result = removeEntry(result, 'annotations', ANNOTATION_INSTALLATION_ID);
  }
  if (trackingMethod === 'label' || trackingMethod === 'annotation+label') {
    result = removeEntry(result, 'labels', LABEL_KEY_APP_INSTANCE);
  }
  return result;
}

/**
 * Returns the live object as it should be compared with the desired one, so that a change from label tracking to
 * annotation tracking alone does not report a difference: a missing tracking annotation is taken from `config`, and
 * the instance label is dropped when `config` does not have it.
 */
export function normalizeTracking<T extends object>(
  config: object | undefined,
  live: T | undefined,
  labelKey: string,
  trackingMethod: string,
): T | undefined {
  if (isOldTrackingMethod(trackingMethod) || !live || !config) return live;
  const getLabel = (object: object) =>
    withPrefix('failed to get app instance label', () => strictEntry(object, 'labels', labelKey, 'for'));
  // CRDs never get tracking annotations.
  if (!getLabel(live) || isCrd(live)) return live;
  let result = live;
  // An annotation that names another application is a real difference and must stay visible.
  if (!strictEntry(live, 'annotations', ANNOTATION_KEY_APP_INSTANCE, 'from target object')) {
    const annotation = strictEntry(config, 'annotations', ANNOTATION_KEY_APP_INSTANCE, 'from target object');
    result = withAnnotation(result, ANNOTATION_KEY_APP_INSTANCE, annotation);
  }
  return getLabel(config) ? result : removeEntry(result, 'labels', labelKey);
}

/**
 * Cuts a value to the 63 characters of a Kubernetes label value and drops the special characters that the cut left
 * at the end. Shorter values are returned as they are.
 */
export function truncateLabel(value: string): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= LABEL_MAX_LENGTH) return value;
  const cut = bytes.subarray(0, LABEL_MAX_LENGTH).toString('latin1');
  const label = cut.replace(/[^a-zA-Z0-9]+$/, '');
  if (label === '') {
    throw new ArgoError('INVALID_ARGUMENT', 'unable to truncate label to not end with a special character');
  }
  return Buffer.from(label, 'latin1').toString();
}

function readAppInstance(object: unknown, installationId: string): AppInstanceValue | undefined {
  if (installationId && readEntry(object, 'annotations', ANNOTATION_INSTALLATION_ID) !== installationId)
    return;
  const text = readEntry(object, 'annotations', ANNOTATION_KEY_APP_INSTANCE);
  if (text === undefined) return undefined;
  try {
    return parseAppInstanceValue(text);
  } catch {
    return undefined;
  }
}

function setAppAnnotation<T extends object>(object: T, options: TrackingOptions): T {
  const value = appInstanceValueOf(object, options.appName, options.namespace);
  // The original reads the annotations once per change; the first of them decides the error text.
  stringMap(object, 'annotations', options.installationId ? 'from target object' : 'for');
  const marked = options.installationId
    ? withAnnotation(object, ANNOTATION_INSTALLATION_ID, options.installationId)
    : removeEntry(object, 'annotations', ANNOTATION_INSTALLATION_ID);
  return withAnnotation(marked, ANNOTATION_KEY_APP_INSTANCE, buildAppInstanceValue(value));
}

function setAppLabel<T extends object>(object: T, key: string, value: string): T {
  return withPrefix('failed to set app instance label', () => {
    stringMap(object, 'labels', 'from target object');
    const labelled = withLabel(object, key, value);
    return key === LABEL_KEY_LEGACY_APP_NAME ? labelPodTemplate(labelled, key, value) : labelled;
  });
}

/** The legacy label is also written to the pod template, so that ReplicaSets and pods carry it. */
function labelPodTemplate<T extends object>(object: T, key: string, value: string): T {
  const { group, kind } = gvkOf(object);
  const isApp = (group === 'apps' || group === 'extensions') && TEMPLATED_APPS.has(kind);
  if (!isApp && !(group === 'batch' && kind === 'Job')) return object;
  const labels = childOf(object, ['spec', 'template', 'metadata', 'labels']);
  const metadata = childOf(object, ['spec', 'template', 'metadata']);
  const template = childOf(object, ['spec', 'template']);
  const spec = childOf(object, ['spec']);
  const newSpec = {
    ...spec,
    template: { ...template, metadata: { ...metadata, labels: { ...labels, [key]: value } } },
  };
  const apiVersion = own(object, 'apiVersion');
  // These old versions copy the template's labels into a missing selector. The selector is written explicitly, so
  // that the tracking label cannot get into it.
  if (isApp && (apiVersion === 'apps/v1beta1' || apiVersion === 'extensions/v1beta1')) {
    if (Object.keys(childOf(object, ['spec', 'selector'])).length === 0) {
      const { [key]: _, ...matchLabels } = labels;
      setOwn(newSpec, 'selector', { matchLabels });
    }
  }
  return { ...object, spec: newSpec };
}

/** The map at a path; a missing one is empty, anything else throws like Kubernetes' `NestedMap`. */
function childOf(object: object, path: readonly string[]): Record<string, unknown> {
  let value: unknown = object;
  for (const [index, field] of path.entries()) {
    if (value === undefined || value === null) return {};
    if (!isObject(value)) throw accessorError(path.slice(0, index + 1), value);
    value = own(value, field);
  }
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw accessorError(path, value);
  return value;
}

const accessorError = (path: readonly string[], value: unknown): ArgoError =>
  new ArgoError(
    'INVALID_ARGUMENT',
    `.${path.join('.')} accessor error: ${describeGoValue(value)}, expected map[string]interface{}`,
  );

/** One label or annotation, or `undefined` when it is missing or the map is not valid. */
function readEntry(object: unknown, field: 'labels' | 'annotations', name: string): string | undefined {
  try {
    return stringMap(object, field, 'from target object').get(name);
  } catch {
    return undefined;
  }
}

function strictEntry(
  object: object,
  field: 'labels' | 'annotations',
  name: string,
  preposition: string,
): string {
  return stringMap(object, field, preposition).get(name) ?? '';
}

function removeEntry<T extends object>(object: T, field: 'labels' | 'annotations', name: string): T {
  if (!stringMap(object, field, 'for').has(name)) return object;
  return field === 'labels' ? withLabel(object, name, undefined) : withAnnotation(object, name, undefined);
}

/** The labels or annotations as a map; throws with the original's text when they are not a map of strings. */
function stringMap(
  object: unknown,
  field: 'labels' | 'annotations',
  preposition: string,
): Map<string, string> {
  const fail = (problem: string): ArgoError => {
    const target = `${gvkText(gvkOf(object))} ${namespaceOf(object)}/${nameOf(object)}`;
    return new ArgoError('INVALID_ARGUMENT', `failed to get ${field} ${preposition} ${target}: ${problem}`);
  };
  const path = ['metadata', field];
  let entries: Record<string, unknown>;
  try {
    entries = isObject(object) ? childOf(object, path) : {};
  } catch (error) {
    if (!(error instanceof ArgoError)) throw error;
    throw fail(error.message);
  }
  const result = new Map<string, string>();
  for (const key of sortedKeys(entries)) {
    const value = own(entries, key);
    if (typeof value !== 'string') {
      const problem = `contains non-string value in the map under key ${JSON.stringify(key)}: ${describeGoValue(value)}`;
      throw fail(`.${path.join('.')} accessor error: ${problem}, expected string`);
    }
    result.set(key, value);
  }
  return result;
}

const gvkText = (gvk: GroupVersionKind): string => {
  const apiVersion = toApiVersion(gvk.group, gvk.version);
  return `${gvk.group ? apiVersion : `/${apiVersion}`}, Kind=${gvk.kind}`;
};

function withPrefix<T>(prefix: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof ArgoError)) throw error;
    throw new ArgoError(error.code, `${prefix}: ${error.message}`, { cause: error });
  }
}
