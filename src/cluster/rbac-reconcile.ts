/**
 * Port of `kubectl auth reconcile`: adds missing rules and subjects, and recreates bindings whose role changed, which
 * an update cannot do. The apply that follows removes what is not wanted any more.
 */
import { retry } from '../async.ts';
import { ArgoError } from '../errors.ts';
import { equalJson, getArray, getObject, getString, type JsonObject } from '../json/index.ts';
import { annotationOf, type KubernetesObject, nameOf, namespaceOf } from '../kube/types.ts';
import { hasReason } from './api-error.ts';
import type { KubeClient, ResourceType } from './client.ts';

/** What was done, in the words of kubectl. */
export type ReconcileOperation = 'none' | 'create' | 'update' | 'recreate';

/** Outcome of {@link reconcileRbac}. */
export interface ReconcileResult {
  object: KubernetesObject;
  operation: ReconcileOperation;
  /** True when the existing object opted out of changes. */
  protected: boolean;
  missingRules: PolicyRule[];
  missingSubjects: Subject[];
}

/** One rule of a role. */
export type PolicyRule = Partial<Record<RuleField, string[]>>;
/** Who gets a role. */
export type Subject = Partial<Record<(typeof SUBJECT_FIELDS)[number], string>>;

const RULE_FIELDS = ['verbs', 'apiGroups', 'resources', 'resourceNames', 'nonResourceURLs'] as const;
type RuleField = (typeof RULE_FIELDS)[number];
const SUBJECT_FIELDS = ['kind', 'apiGroup', 'name', 'namespace'] as const;

const AUTO_UPDATE = 'rbac.authorization.kubernetes.io/autoupdate';
const CLUSTER_ROLE_SELECTORS = ['aggregationRule', 'clusterRoleSelectors'] as const;

/** Reconciles a Role, ClusterRole, RoleBinding or ClusterRoleBinding of `rbac.authorization.k8s.io/v1`. */
export function reconcileRbac(
  client: KubeClient,
  type: ResourceType,
  expected: KubernetesObject,
  options: { dryRun: boolean; signal?: AbortSignal | undefined },
): Promise<ReconcileResult> {
  return retry(() => reconcileOnce(client, type, expected, options), {
    attempts: 3,
    delayMs: 0,
    isRetryable: (error) => hasReason(error, 'Conflict'),
    signal: options.signal,
  });
}

async function reconcileOnce(
  client: KubeClient,
  type: ResourceType,
  expected: KubernetesObject,
  { dryRun, signal }: { dryRun: boolean; signal?: AbortSignal | undefined },
): Promise<ReconcileResult> {
  const isRole = type.name === 'roles' || type.name === 'clusterroles';
  // The namespace of the application can be set on objects that belong to no namespace, too.
  const namespace = type.namespaced ? namespaceOf(expected) : '';
  const name = nameOf(expected);
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await client.get(type, name, { namespace, signal }).catch((error: unknown) => {
      if (hasReason(error, 'NotFound')) return undefined;
      throw error;
    });
    const result = isRole ? reconcileRole(existing, expected) : reconcileBinding(existing, expected);
    if (result.protected || dryRun || result.operation === 'none') return result;
    try {
      return { ...result, object: await write(result.object, result.operation, existing) };
    } catch (error) {
      // Somebody created or deleted it since it was read.
      if (!hasReason(error, 'AlreadyExists', 'NotFound')) throw error;
    }
  }
  throw new ArgoError('CONFLICT', 'exceeded maximum attempts');

  async function write(
    object: KubernetesObject,
    operation: ReconcileOperation,
    existing: KubernetesObject | undefined,
  ): Promise<KubernetesObject> {
    if (operation === 'update') return client.update(type, object, { namespace, signal });
    if (operation === 'recreate') {
      const uid = existing?.metadata?.uid;
      const preconditions = uid === undefined ? {} : { preconditions: { uid } };
      await client.delete(type, name, { namespace, signal, ...preconditions }).catch((error: unknown) => {
        if (!hasReason(error, 'NotFound')) throw error;
      });
    }
    return client.create(type, object, { namespace, signal });
  }
}

const isProtected = (existing: KubernetesObject): boolean => annotationOf(existing, AUTO_UPDATE) === 'false';

function reconcileRole(existing: KubernetesObject | undefined, expected: KubernetesObject): ReconcileResult {
  const wantedRules = rulesOf(expected);
  const shared = { missingSubjects: [], protected: existing !== undefined && isProtected(existing) };
  if (!existing) return { ...shared, object: expected, operation: 'create', missingRules: wantedRules };

  const { object, isChanged } = withMergedMetadata(existing, expected);
  let operation: ReconcileOperation = isChanged ? 'update' : 'none';
  const missingRules = uncoveredRules(rulesOf(existing), wantedRules);
  if (missingRules.length > 0) {
    object.rules = [...getArray(existing, 'rules'), ...missingRules];
    operation = 'update';
  }
  const wanted = getObject(expected, 'aggregationRule');
  const current = getObject(existing, 'aggregationRule');
  if (!wanted && current) {
    delete object.aggregationRule;
    operation = 'update';
  } else if (wanted) {
    const selectors = getArray(existing, ...CLUSTER_ROLE_SELECTORS);
    const missing = getArray(expected, ...CLUSTER_ROLE_SELECTORS).filter(
      (selector) => !selectors.some((other) => equalJson(selector, other)),
    );
    if (missing.length > 0) {
      object.aggregationRule = { ...current, clusterRoleSelectors: [...selectors, ...missing] };
      operation = 'update';
    }
  }
  return { ...shared, object, operation, missingRules };
}

function reconcileBinding(
  existing: KubernetesObject | undefined,
  expected: KubernetesObject,
): ReconcileResult {
  const wanted = subjectsOf(expected);
  const shared = { missingRules: [], protected: existing !== undefined && isProtected(existing) };
  if (!existing) return { ...shared, object: expected, operation: 'create', missingSubjects: wanted };

  const roleRef = (object: KubernetesObject): string[] =>
    ['apiGroup', 'kind', 'name'].map((field) => getString(object, 'roleRef', field));
  if (!equalJson(roleRef(existing), roleRef(expected)))
    return { ...shared, object: expected, operation: 'recreate', missingSubjects: [] };

  const { object, isChanged } = withMergedMetadata(existing, expected);
  const isSame = (a: Subject, b: Subject): boolean =>
    SUBJECT_FIELDS.every((field) => (a[field] ?? '') === (b[field] ?? ''));
  const missingSubjects: Subject[] = [];
  const known = subjectsOf(existing);
  for (const subject of wanted) {
    if (![...known, ...missingSubjects].some((other) => isSame(subject, other)))
      missingSubjects.push(subject);
  }
  if (missingSubjects.length > 0) object.subjects = [...getArray(existing, 'subjects'), ...missingSubjects];
  const operation = isChanged || missingSubjects.length > 0 ? 'update' : 'none';
  return { ...shared, object, operation, missingSubjects };
}

/** A copy of `existing` with the labels and annotations of `expected` added. The existing values win. */
function withMergedMetadata(
  existing: KubernetesObject,
  expected: KubernetesObject,
): { object: KubernetesObject; isChanged: boolean } {
  const metadata: JsonObject = { ...existing.metadata };
  let isChanged = false;
  for (const field of ['annotations', 'labels']) {
    const wanted = getObject(expected, 'metadata', field);
    const current = getObject(existing, 'metadata', field);
    if (!wanted) continue;
    const merged = { ...wanted, ...current };
    // An empty map in the manifest counts as a change, like in the original.
    if (current && equalJson(merged, current)) continue;
    metadata[field] = merged;
    isChanged = true;
  }
  return { object: { ...existing, metadata }, isChanged };
}

const rulesOf = (role: KubernetesObject): PolicyRule[] =>
  getArray(role, 'rules').map((rule) =>
    Object.fromEntries(
      RULE_FIELDS.map((field) => [field, getArray(rule, field).map(String)] as const).filter(
        ([, values]) => values.length > 0,
      ),
    ),
  );

const subjectsOf = (binding: KubernetesObject): Subject[] =>
  getArray(binding, 'subjects').map((subject) =>
    Object.fromEntries(
      SUBJECT_FIELDS.map((field) => [field, getString(subject, field)] as const).filter(
        ([, value]) => value !== '',
      ),
    ),
  );

/** The parts of `wanted` that `owned` does not allow, broken down into rules for one verb and resource each. */
export function uncoveredRules(owned: readonly PolicyRule[], wanted: readonly PolicyRule[]): PolicyRule[] {
  return wanted.flatMap(breakDown).filter((rule) => !owned.some((owner) => covers(owner, rule)));
}

function breakDown(rule: PolicyRule): PolicyRule[] {
  const { verbs = [], apiGroups = [], resources = [], resourceNames = [], nonResourceURLs = [] } = rule;
  const names = resourceNames.length > 0 ? resourceNames.map((name) => ({ resourceNames: [name] })) : [{}];
  return [
    ...apiGroups.flatMap((group) =>
      resources.flatMap((resource) =>
        verbs.flatMap((verb) =>
          names.map((name) => ({ apiGroups: [group], resources: [resource], verbs: [verb], ...name })),
        ),
      ),
    ),
    ...nonResourceURLs.flatMap((url) => verbs.map((verb) => ({ nonResourceURLs: [url], verbs: [verb] }))),
  ];
}

function covers(owner: PolicyRule, rule: PolicyRule): boolean {
  const all = (field: RuleField, matches: (owned: string, wanted: string) => boolean): boolean =>
    (rule[field] ?? []).every((wanted) => (owner[field] ?? []).some((owned) => matches(owned, wanted)));
  const equalOrStar = (owned: string, wanted: string): boolean => owned === '*' || owned === wanted;
  const names = owner.resourceNames ?? [];
  return (
    all('verbs', equalOrStar) &&
    all('apiGroups', equalOrStar) &&
    all('resources', coversResource) &&
    all('nonResourceURLs', coversUrl) &&
    (names.length === 0 ||
      ((rule.resourceNames ?? []).length > 0 && all('resourceNames', (owned, wanted) => owned === wanted)))
  );
}

/** A star covers everything, and a star with a subresource covers that subresource of every resource. */
function coversResource(owned: string, wanted: string): boolean {
  const slash = wanted.indexOf('/');
  return owned === '*' || owned === wanted || (slash !== -1 && owned === `*${wanted.slice(slash)}`);
}

const coversUrl = (owned: string, wanted: string): boolean =>
  owned === wanted || (owned.endsWith('*') && wanted.startsWith(owned.replace(/\*+$/, '')));

/** The lines `kubectl auth reconcile` writes about the changes it made. */
export function describeReconcile(result: ReconcileResult): string {
  if (result.operation === 'none') return '';
  const caveat = result.protected ? `, but object opted out (${AUTO_UPDATE}: false)` : '';
  const lines = [`\treconciliation required ${result.operation}${caveat}`];
  if (result.missingSubjects.length > 0) {
    lines.push('\tmissing subjects added:');
    for (const subject of result.missingSubjects)
      lines.push(`\t\t${goStruct(SUBJECT_FIELDS, (field) => subject[field] ?? '')}`);
  }
  if (result.missingRules.length > 0) {
    lines.push('\tmissing rules added:');
    for (const rule of result.missingRules)
      lines.push(`\t\t${goStruct(RULE_FIELDS, (field) => `[${(rule[field] ?? []).join(' ')}]`)}`);
  }
  return lines.map((line) => `${line}\n`).join('');
}

/** Prints fields like Go's `%+v` prints a struct. */
const goStruct = <F extends string>(fields: readonly F[], value: (field: F) => string): string =>
  `{${fields.map((field) => `${goName(field)}:${value(field)}`).join(' ')}}`;

const goName = (field: string): string =>
  field === 'apiGroups'
    ? 'APIGroups'
    : field === 'apiGroup'
      ? 'APIGroup'
      : field[0]?.toUpperCase() + field.slice(1);
