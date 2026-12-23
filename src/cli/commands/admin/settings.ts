/** `argocd admin settings`: checks settings before anyone uses them. */
import { ArgoError, errorMessage, wrapError } from '../../../errors.ts';
import { type SettingsManager, validateOidcConfig } from '../../../settings/index.ts';
import { parseDexConfig } from '../../../settings/server-settings.ts';
import { command } from '../../parser/command.ts';
import { texts } from '../../parser/flags.ts';
import { helpGroup } from './common.ts';
import { rbacCommand } from './rbac.ts';
import { resourceOverridesCommand } from './resource-overrides.ts';
import { openSettings, settingsFlags } from './settings-files.ts';

/** Checks some settings and returns what they are, in a few words. */
type Validator = (settings: SettingsManager) => string;

const VALIDATORS: ReadonlyMap<string, Validator> = new Map<string, Validator>([
  ['accounts', (settings) => `${settings.getAccounts().size} accounts`],
  ['general', validateGeneral],
  [
    'kustomize',
    (settings) => {
      const { BuildOptions, Versions } = settings.getKustomizeSettings();
      const count = Versions?.length ?? 0;
      return `${BuildOptions || 'default options'}${count > 0 ? ` (${count} versions)` : ''}`;
    },
  ],
  ['resource-overrides', (settings) => `${settings.getResourceOverrides().size} resource overrides`],
]);

/** Every check runs, so that the user learns about all errors at once. */
function validateGeneral(settings: SettingsManager): string {
  let summary = '';
  const checks: (() => unknown)[] = [
    () => {
      summary = summarizeSso(settings);
    },
    () => settings.getAppInstanceLabelKey(),
    () => settings.getHelp(),
    () => settings.getGoogleAnalytics(),
  ];
  const errors: string[] = [];
  for (const check of checks) {
    try {
      check();
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  if (errors.length > 0) throw new ArgoError('CONFIG_INVALID', errors.join('\n'));
  return summary;
}

function summarizeSso(manager: SettingsManager): string {
  const { dexConfig, oidcConfigRaw, url } = manager.getSettings();
  if (dexConfig === '' && oidcConfigRaw === '') return 'SSO is not configured';
  try {
    if (dexConfig === '') validateOidcConfig(oidcConfigRaw);
    else parseDexConfig(dexConfig);
  } catch (error) {
    throw wrapError(dexConfig === '' ? 'invalid oidc.config' : 'invalid dex.config', error);
  }
  const provider = dexConfig === '' ? 'OIDC' : 'Dex';
  return `${provider} is configured${url === '' ? " ('url' field is missing)" : ''}`;
}

const validateCommand = command({
  use: 'validate',
  short: 'Validate settings',
  long: "Validates settings specified in 'argocd-cm' ConfigMap and 'argocd-secret' Secret",
  example: `
#Validates all settings in the specified YAML file
argocd admin settings validate --argocd-cm-path ./argocd-cm.yaml

#Validates accounts and plugins settings in Kubernetes cluster of current kubeconfig context
argocd admin settings validate --group accounts --group plugins --load-cluster-settings`,
  flags: {
    group: texts({
      usage:
        'Optional list of setting groups that have to be validated ( one of: accounts, general, kustomize, resource-overrides)',
    }),
  },
  run: async (cli, _args, { group: groups }) => {
    const { settings, collectLogs } = await openSettings(cli);
    const chosen = groups.length > 0 ? groups : [...VALIDATORS.keys()];
    chosen.forEach((group, index) => {
      const validate = VALIDATORS.get(group);
      if (validate === undefined) throw new ArgoError('INVALID_ARGUMENT', `unknown group '${group}'`);
      const logs = collectLogs(() => {
        try {
          const summary = validate(settings);
          cli.printLine(`✅ ${group}`);
          if (summary !== '') cli.printLine(summary);
        } catch (error) {
          cli.printLine(`❌ ${group}`);
          cli.printLine(errorMessage(error));
        }
      });
      if (logs !== '') cli.printLine(logs);
      if (index < chosen.length - 1) cli.printLine();
    });
  },
});

/** `argocd admin settings` */
export const settingsCommand = helpGroup({
  use: 'settings',
  short: 'Provides set of commands for settings validation and troubleshooting',
  persistentFlags: settingsFlags,
  commands: [validateCommand, resourceOverridesCommand, rbacCommand],
});
