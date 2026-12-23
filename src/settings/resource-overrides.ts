/** How single kinds of resources are treated: health checks, actions and ignored fields. */
import type { OverrideIgnoreDiff, ResourceOverride } from '../api/types.ts';
import type { ResourceOverrides } from '../diff/ignore.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import {
  decodeYaml,
  flag,
  list,
  mapOf,
  parseBool,
  type Shape,
  strictText,
  struct,
  text,
} from './go-decode.ts';
import type { Data } from './objects.ts';

/** The setting `resource.compareoptions`. */
export interface ResourceCompareOptions {
  /** Leaves the rules that a cluster role got by aggregation out of comparisons. */
  readonly ignoreAggregatedRoles: boolean;
  /** Which objects are compared without `status`: `all`, `crd` or `none`. */
  readonly ignoreResourceStatusField: string;
  /** Changes of fields that `ignoreDifferences` names do not cause a refresh either. */
  readonly ignoreDifferencesOnResourceUpdates: boolean;
}

const PREFIX = 'resource.customizations';
const ALL_KINDS = '*/*';
const CRD = 'apiextensions.k8s.io/CustomResourceDefinition';

const COMPARE_OPTIONS = struct('settings.ArgoCDDiffOptions', {
  ignoreAggregatedRoles: flag,
  ignoreResourceStatusField: text,
  ignoreDifferencesOnResourceUpdates: flag,
});
const IGNORE_DIFF = struct('v1alpha1.OverrideIgnoreDiff', {
  jsonPointers: list(text),
  jqPathExpressions: list(text),
  managedFieldsManagers: list(text),
});
const KNOWN_FIELDS = list(struct('v1alpha1.KnownTypeField', { field: text, type: text }));
const RAW_OVERRIDE = struct('v1alpha1.rawResourceOverride', {
  'health.lua': strictText,
  'health.lua.useOpenLibs': flag,
  actions: text,
  ignoreDifferences: strictText,
  ignoreResourceUpdates: strictText,
  knownTypeFields: KNOWN_FIELDS,
});

const NO_FIELDS: OverrideIgnoreDiff = {
  jsonPointers: null,
  jqPathExpressions: null,
  managedFieldsManagers: null,
};
const NO_OVERRIDE: ResourceOverride = {
  HealthLua: '',
  UseOpenLibs: false,
  Actions: '',
  IgnoreDifferences: NO_FIELDS,
  IgnoreResourceUpdates: NO_FIELDS,
  KnownTypeFields: null,
};

const parseIgnoreDiff = (yaml = ''): OverrideIgnoreDiff => ({
  ...NO_FIELDS,
  ...decodeYaml(yaml, IGNORE_DIFF),
});

const OVERRIDE: Shape<ResourceOverride> = {
  type: 'v1alpha1.ResourceOverride',
  zero: NO_OVERRIDE,
  read(value, _path, decoder) {
    const raw = decoder.read(RAW_OVERRIDE, value, []) ?? {};
    return {
      HealthLua: raw['health.lua'] ?? '',
      UseOpenLibs: raw['health.lua.useOpenLibs'] ?? false,
      Actions: raw.actions ?? '',
      IgnoreDifferences: parseIgnoreDiff(raw.ignoreDifferences),
      IgnoreResourceUpdates: parseIgnoreDiff(raw.ignoreResourceUpdates),
      KnownTypeFields: raw.knownTypeFields ?? null,
    };
  },
};

/** Reads `resource.compareoptions`. Throws CONFIG_INVALID. */
export function parseCompareOptions(data: Data): ResourceCompareOptions {
  return {
    ignoreAggregatedRoles: false,
    ignoreResourceStatusField: 'all',
    ignoreDifferencesOnResourceUpdates: true,
    ...decodeYaml(data.get('resource.compareoptions') ?? '', COMPARE_OPTIONS),
  };
}

/**
 * Reads `resource.customizations` and the keys `resource.customizations.<type>.<group>_<kind>`, which win. Unless
 * the compare options say otherwise, `status` is ignored everywhere. Throws CONFIG_INVALID.
 */
export function parseResourceOverrides(data: Data, logger: Logger): ResourceOverrides {
  const overrides =
    decodeYaml(data.get(PREFIX) ?? '', mapOf(OVERRIDE)) ?? new Map<string, ResourceOverride>();
  for (const [key, value] of [...data].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [, , type, groupKind] = /^(resource\.customizations[^.]*)\.([^.]*)\.(.*)$/s.exec(key) ?? [];
    if (type === undefined || groupKind === undefined) continue;
    const overrideKey = overrideKeyOf(groupKind);
    overrides.set(overrideKey, withSplitKey(overrides.get(overrideKey) ?? NO_OVERRIDE, type, value));
  }
  const field = statusFieldOf(data);
  if (field === 'crd') ignorePointers(overrides, CRD, ['/status']);
  else if (!['none', 'off', 'false'].includes(field)) {
    if (field !== '' && field !== 'all')
      logger.warn(
        `Unrecognized value for ignoreResourceStatusField - ${field}, ignore status for all resources`,
      );
    ignorePointers(overrides, ALL_KINDS, ['/status']);
  }
  return overrides;
}

function statusFieldOf(data: Data): string {
  try {
    return parseCompareOptions(data).ignoreResourceStatusField;
  } catch (error) {
    const reason = `failed to get compare options: ${errorMessage(error)}`;
    throw new ArgoError('CONFIG_INVALID', reason, { cause: error });
  }
}

function overrideKeyOf(groupKind: string): string {
  const parts = groupKind.split('_');
  if (parts.length > 2 || groupKind === '')
    throw new ArgoError(
      'CONFIG_INVALID',
      `group kind should be in format \`resource.customizations.<type>.<group_kind>\` or resource.customizations.<type>.<kind>\`, got group kind: '${groupKind}'`,
    );
  return groupKind === 'all' ? ALL_KINDS : parts.join('/');
}

function withSplitKey(override: ResourceOverride, type: string, value: string): ResourceOverride {
  switch (type) {
    case 'health':
      return { ...override, HealthLua: value };
    case 'useOpenLibs':
      return { ...override, UseOpenLibs: parseBool(value) };
    case 'actions':
      return { ...override, Actions: value };
    case 'ignoreDifferences':
      return { ...override, IgnoreDifferences: parseIgnoreDiff(value) };
    case 'ignoreResourceUpdates':
      return { ...override, IgnoreResourceUpdates: parseIgnoreDiff(value) };
    case 'knownTypeFields':
      return { ...override, KnownTypeFields: decodeYaml(value, KNOWN_FIELDS) ?? null };
    default:
      throw new ArgoError('CONFIG_INVALID', `resource customization type ${type} not supported`);
  }
}

function ignorePointers(
  overrides: Map<string, ResourceOverride>,
  key: string,
  pointers: readonly string[],
): void {
  const override = overrides.get(key) ?? NO_OVERRIDE;
  const { IgnoreDifferences: ignored } = override;
  overrides.set(key, {
    ...override,
    IgnoreDifferences: { ...ignored, jsonPointers: [...(ignored.jsonPointers ?? []), ...pointers] },
  });
}

/** The overrides to use when deciding whether a changed live object needs a refresh, from the other overrides. */
export function ignoreResourceUpdatesOverrides(
  overrides: ResourceOverrides,
  options: ResourceCompareOptions,
): ResourceOverrides {
  const both = (first: string[] | null, second: string[] | null): string[] | null =>
    second && options.ignoreDifferencesOnResourceUpdates ? [...(first ?? []), ...second] : first;
  const result = new Map<string, ResourceOverride>();
  for (const [key, override] of overrides) {
    const { IgnoreResourceUpdates: updates, IgnoreDifferences: differences } = override;
    result.set(key, {
      ...override,
      IgnoreDifferences: {
        jsonPointers: both(updates.jsonPointers, differences.jsonPointers),
        jqPathExpressions: both(updates.jqPathExpressions, differences.jqPathExpressions),
        managedFieldsManagers: both(updates.managedFieldsManagers, differences.managedFieldsManagers),
      },
      IgnoreResourceUpdates: NO_FIELDS,
    });
  }
  ignorePointers(result, ALL_KINDS, [
    '/metadata/resourceVersion',
    '/metadata/generation',
    '/metadata/managedFields',
  ]);
  return result;
}
