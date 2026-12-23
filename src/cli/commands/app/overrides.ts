/** The settings for kinds of resources, as the API sends them. */
import type { OverrideIgnoreDiff, ResourceOverride } from '../../../api/types.ts';
import type { ResourceOverrides } from '../../../diff/ignore.ts';
import { getArray } from '../../../json/index.ts';
import type { messages } from '../../../rpc/index.ts';
import { parseYaml } from '../../../yaml/index.ts';

/** Reads the settings by group and kind. */
export const overridesOf = ({ resourceOverrides = {} }: messages.Settings): ResourceOverrides =>
  new Map(
    Object.entries(resourceOverrides).map(([kind, override]): [string, ResourceOverride] => [
      kind,
      {
        HealthLua: override['health.lua'] ?? '',
        UseOpenLibs: override['health.lua.useOpenLibs'] ?? false,
        Actions: override.actions ?? '',
        IgnoreDifferences: ignoreRules(override.ignoreDifferences),
        IgnoreResourceUpdates: ignoreRules(override.ignoreResourceUpdates),
        KnownTypeFields: override.knownTypeFields ?? null,
      },
    ]),
  );

function ignoreRules(yaml = ''): OverrideIgnoreDiff {
  const rules = parseYaml(yaml);
  const list = (name: string): string[] => getArray(rules, name).map(String);
  return {
    jsonPointers: list('jsonPointers'),
    jqPathExpressions: list('jqPathExpressions'),
    managedFieldsManagers: list('managedFieldsManagers'),
  };
}
