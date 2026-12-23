/** `argocd admin settings resource-overrides`: tries customizations of resources with a manifest. */
import type { OverrideIgnoreDiff, ResourceOverride } from '../../../api/types.ts';
import { createNormalizer, type ResourceOverrides } from '../../../diff/ignore.ts';
import { customHealthChecks } from '../../../health/custom.ts';
import { resourceHealth } from '../../../health/index.ts';
import { cloneJson, compareStrings, equalJson, setOwn } from '../../../json/index.ts';
import { gvkOf, type KubernetesObject, nameOf } from '../../../kube/types.ts';
import {
  executeResourceAction,
  executeResourceActionDiscovery,
  getResourceAction,
  getResourceActionDiscovery,
  overrideKey,
  type ResourceActions,
} from '../../../lua/index.ts';
import { milliseconds } from '../../../programs/flags.ts';
import { decodeYaml, flag, list, struct, text as textShape } from '../../../settings/go-decode.ts';
import type { Cli } from '../../cli.ts';
import { showDifference } from '../../editor.ts';
import { splitPair } from '../../labels.ts';
import { yamlOf } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { duration, texts } from '../../parser/flags.ts';
import { helpGroup, readYamlObject } from './common.ts';
import { type CheckedSettings, openSettings } from './settings-files.ts';

/** A manifest with the customizations. */
interface Subject {
  readonly object: KubernetesObject;
  /** Group and kind, for messages. */
  readonly title: string;
  readonly checked: CheckedSettings;
}

async function readSubject(cli: Cli, file: string | undefined): Promise<Subject> {
  const object = readYamlObject(await cli.readFile(file ?? cli.exitWithHelp()));
  const { group, kind } = gvkOf(object);
  return { object, title: `'${group}/${kind}'`, checked: await openSettings(cli) };
}

const differencesCommand = command({
  use: 'ignore-differences RESOURCE_YAML_PATH',
  short: 'Renders fields excluded from diffing',
  long: "Renders ignored fields using the 'ignoreDifferences' setting specified in the 'resource.customizations' field of 'argocd-cm' ConfigMap",
  example: `
argocd admin settings resource-overrides ignore-differences ./deploy.yaml --argocd-cm-path ./argocd-cm.yaml`,
  flags: {},
  run: async (cli, [file]) => {
    const subject = await readSubject(cli, file);
    const overrides = subject.checked.settings.getResourceOverrides();
    const rules = overrides.get(overrideKey(subject.object))?.IgnoreDifferences;
    if (hasNoRules(rules)) return cli.printLine(`Ignore differences are not configured for ${subject.title}`);
    await showIgnored(cli, subject, overrides, { rules, setting: 'ignoreDifferences' });
  },
});

const updatesCommand = command({
  use: 'ignore-resource-updates RESOURCE_YAML_PATH',
  short: 'Renders fields excluded from resource updates',
  long: "Renders ignored fields using the 'ignoreResourceUpdates' setting specified in the 'resource.customizations' field of 'argocd-cm' ConfigMap",
  example: `
argocd admin settings resource-overrides ignore-resource-updates ./deploy.yaml --argocd-cm-path ./argocd-cm.yaml`,
  flags: {
    'ignore-normalizer-jq-execution-timeout': duration({
      usage: 'Set ignore normalizer JQ execution timeout',
      default: 1_000_000_000n,
    }),
  },
  run: async (cli, [file], flags) => {
    const subject = await readSubject(cli, file);
    const overrides = subject.checked.settings.getIgnoreResourceUpdatesOverrides();
    const override = overrides.get(overrideKey(subject.object));
    if (override === undefined) return cli.printLine(`No overrides configured for ${subject.title}`);
    // Here the rules are those for differences.
    const rules = override.IgnoreResourceUpdates;
    if (hasNoRules(rules))
      return cli.printLine(`Ignore resource updates are not configured for ${subject.title}`);
    const jqTimeoutMs = milliseconds(flags['ignore-normalizer-jq-execution-timeout']);
    await showIgnored(cli, subject, overrides, { rules, setting: 'ignoreResourceUpdates', jqTimeoutMs });
  },
});

type Rules = Partial<OverrideIgnoreDiff> | undefined;

const hasNoRules = (rules: Rules): boolean =>
  !rules?.jsonPointers?.length && !rules?.jqPathExpressions?.length;

/** Shows which fields the rules remove from the manifest. */
async function showIgnored(
  cli: Cli,
  { object, checked }: Subject,
  overrides: ResourceOverrides,
  options: { readonly rules: Rules; readonly setting: string; readonly jqTimeoutMs?: number },
): Promise<void> {
  const { rules, setting, jqTimeoutMs = 0 } = options;
  const normalize = createNormalizer([], overrides, {
    logger: checked.log,
    ...(jqTimeoutMs > 0 && { jqTimeoutMs }),
  });
  let normalized: object = object;
  const logs = checked.collectLogs(() => {
    normalized = normalize(cloneJson(object));
  });
  if (logs !== '') cli.printLine(logs);
  if (equalJson(object, normalized)) {
    const texts = [rules?.jsonPointers, rules?.jqPathExpressions, rules?.managedFieldsManagers];
    const summary = texts.map((items) => `[${(items ?? []).join(' ')}]`).join(' ');
    cli.printLine(`No fields are ignored by ${setting} settings: \n{${summary}}`);
    return;
  }
  cli.print('Following fields are ignored:\n\n');
  await showDifference(cli, nameOf(object), object, normalized);
}

const healthCommand = command({
  use: 'health RESOURCE_YAML_PATH',
  short: 'Assess resource health',
  long: "Assess resource health using the lua script configured in the 'resource.customizations' field of 'argocd-cm' ConfigMap",
  example: `
argocd admin settings resource-overrides health ./deploy.yaml --argocd-cm-path ./argocd-cm.yaml`,
  flags: {},
  run: async (cli, [file]) => {
    const { object, title, checked } = await readSubject(cli, file);
    const health = resourceHealth(object, customHealthChecks(checked.settings.getResourceOverrides()));
    if (health === undefined) return cli.printLine(`Health script is not configured for ${title}`);
    cli.printLine(`STATUS: ${health.status}`);
    cli.printLine(`MESSAGE: ${health.message ?? ''}`);
  },
});

const DEFINITION = struct('v1alpha1.ResourceActionDefinition', { name: textShape, 'action.lua': textShape });
const ACTIONS = struct('v1alpha1.ResourceActions', {
  'discovery.lua': textShape,
  definitions: list(DEFINITION),
  mergeBuiltinActions: flag,
});

/** The scripts of a customization with actions. */
function actionsOf({ Actions }: Pick<ResourceOverride, 'Actions'>): ResourceActions {
  const { definitions = [], ...rest } = decodeYaml(Actions, ACTIONS) ?? {};
  return {
    ...rest,
    definitions: definitions.map(({ name = '', 'action.lua': script = '' }) => ({
      name,
      'action.lua': script,
    })),
  };
}

const listCommand = command({
  use: 'list-actions RESOURCE_YAML_PATH',
  short: 'List available resource actions',
  long: "List actions available for given resource action using the lua scripts configured in the 'resource.customizations' field of 'argocd-cm' ConfigMap and outputs updated fields",
  example: `
argocd admin settings resource-overrides action list /tmp/deploy.yaml --argocd-cm-path ./argocd-cm.yaml`,
  flags: {},
  run: async (cli, [file]) => {
    const { object, title, checked } = await readSubject(cli, file);
    const key = overrideKey(object);
    const override = checked.settings.getResourceOverrides().get(key);
    if (!override?.Actions) return cli.printLine(`Actions are not configured for ${title}`);
    const scripts = getResourceActionDiscovery(object, { [key]: { actions: actionsOf(override) } });
    const actions = executeResourceActionDiscovery(object, scripts);
    actions.sort((a, b) => compareStrings(a.name, b.name));
    cli.printTable([
      'NAME\tDISABLED',
      ...actions.map(({ name, disabled = false }) => `${name}\t${disabled}`),
    ]);
  },
});

const runCommand = command({
  use: 'run-action RESOURCE_YAML_PATH ACTION',
  aliases: ['action'],
  short: 'Executes resource action',
  long: "Executes resource action using the lua script configured in the 'resource.customizations' field of 'argocd-cm' ConfigMap and outputs updated fields",
  example: `
argocd admin settings resource-overrides action /tmp/deploy.yaml restart --argocd-cm-path ./argocd-cm.yaml`,
  flags: {
    param: texts({ usage: 'Action parameters (e.g. --param key1=value1)' }),
  },
  run: async (cli, [file, action], flags) => {
    if (action === undefined) return cli.exitWithHelp();
    const parameters = actionParameters(cli, flags.param);
    const { object, title, checked } = await readSubject(cli, file);
    const key = overrideKey(object);
    const override = checked.settings.getResourceOverrides().get(key);
    if (!override?.Actions) return cli.printLine(`Actions are not configured for ${title}`);
    const { actionLua } = getResourceAction(object, action, { [key]: { actions: actionsOf(override) } });
    for (const { operation, resource } of executeResourceAction(object, actionLua, parameters)) {
      if (operation === 'patch') {
        cli.print('Following fields have been changed:\n\n');
        await showDifference(cli, nameOf(object), object, resource);
      }
      if (operation === 'create') cli.printLine(`Following resource was created:\n${yamlOf(resource)}`);
    }
  },
});

function actionParameters(cli: Cli, pairs: readonly string[]): Record<string, string> {
  const parameters: Record<string, string> = {};
  for (const pair of pairs) {
    const [name, value] = splitPair(pair);
    if (value === undefined) cli.fatal(`Invalid parameter format: ${pair}`);
    setOwn(parameters, name, value);
  }
  return parameters;
}

/** `argocd admin settings resource-overrides` */
export const resourceOverridesCommand = helpGroup({
  use: 'resource-overrides',
  short: 'Troubleshoot resource overrides',
  flags: {},
  commands: [differencesCommand, updatesCommand, listCommand, runCommand, healthCommand],
});
