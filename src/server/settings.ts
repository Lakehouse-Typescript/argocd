/** `cluster.SettingsService`: the settings that the user interface and the command line client need. */
import type { ResourceOverride } from '../api/types.ts';
import type { messages, ServerCall, ServerExtra, SettingsService } from '../rpc/index.ts';
import { decodeYaml, list, struct, text } from '../settings/go-decode.ts';
import type { ServerSettings } from '../settings/index.ts';
import { wrapCause } from '../settings/index.ts';
import { stringifyYaml } from '../yaml/index.ts';
import { isLoggedIn } from './authentication.ts';
import type { ServerContext } from './context.ts';

/** Features of the server that its settings do not have. */
export interface ServerFeatures {
  readonly disableAuth: boolean;
  readonly hydratorEnabled: boolean;
  readonly syncWithReplaceAllowed: boolean;
}

type Context = Pick<ServerContext, 'applicationNamespaces' | 'namespace' | 'repoService' | 'settings'>;

const DEX_CONFIG = struct('settings.DexConfig', {
  connectors: list(struct('settings.Connector', { name: text, type: text, id: text })),
});

/** Implements the service. */
export class SettingsServer implements SettingsService<ServerExtra> {
  readonly #context: Context;
  readonly #features: ServerFeatures;

  constructor(context: Context, features: ServerFeatures) {
    this.#context = context;
    this.#features = features;
  }

  /** Works for everybody, as the login page needs it. Some settings are only for users who have logged in. */
  async get(_query: messages.SettingsQuery, call: ServerCall): Promise<messages.Settings> {
    const { applicationNamespaces, settings: manager } = this.#context;
    const { hydratorEnabled, syncWithReplaceAllowed } = this.#features;
    const settings = manager.getSettings();
    const { chatText, chatUrl, binaryUrls } = manager.getHelp();
    const canLogIn = [...manager.getAccounts().values()].some(
      ({ enabled, capabilities }) => enabled && capabilities.includes('login'),
    );
    const dexConfig = dexConfigOf(settings);
    const oidcConfig = oidcConfigOf(settings);
    return {
      url: settings.url,
      additionalUrls: [...settings.additionalUrls],
      appLabelKey: manager.getAppInstanceLabelKey(),
      statusBadgeEnabled: settings.statusBadgeEnabled,
      statusBadgeRootUrl: settings.statusBadgeRootUrl,
      kustomizeOptions: { BuildOptions: settings.kustomizeBuildOptions, BinaryPath: '', Versions: null },
      googleAnalytics: manager.getGoogleAnalytics(),
      help: { chatUrl, chatText, binaryUrls: Object.fromEntries(binaryUrls) },
      userLoginsDisabled: !canLogIn,
      kustomizeVersions: (manager.getKustomizeSettings().Versions ?? []).map(({ Name }) => Name),
      uiCssURL: settings.uiCssUrl,
      uiLoginButtonText: settings.uiLoginButtonText,
      trackingMethod: manager.getTrackingMethod(),
      installationID: manager.getInstallationId(),
      execEnabled: settings.execEnabled,
      appsInAnyNamespaceEnabled: applicationNamespaces.length > 0,
      impersonationEnabled: settings.impersonationEnabled,
      hydratorEnabled,
      syncWithReplaceAllowed,
      resourceViewEnabled: settings.resourceViewEnabled,
      ...this.#internalSettings(settings, call),
      ...(dexConfig && { dexConfig }),
      ...(oidcConfig && { oidcConfig }),
    };
  }

  #internalSettings(settings: ServerSettings, call: ServerCall): messages.Settings {
    const { namespace, settings: manager } = this.#context;
    if (!isLoggedIn(call) && !this.#features.disableAuth) return {};
    return {
      uiBannerContent: settings.uiBannerContent,
      uiBannerURL: settings.uiBannerUrl,
      uiBannerPermanent: settings.uiBannerPermanent,
      uiBannerPosition: settings.uiBannerPosition,
      controllerNamespace: namespace,
      resourceOverrides: Object.fromEntries(
        [...manager.getResourceOverrides()].map(([kind, override]) => [kind, overrideMessage(override)]),
      ),
      ...(isLoggedIn(call) && { passwordPattern: settings.passwordPattern }),
    };
  }

  async getPlugins(
    _query: messages.SettingsQuery,
    { signal }: ServerCall,
  ): Promise<messages.SettingsPluginsResponse> {
    try {
      const { items = [] } = await this.#context.repoService.listPlugins({ signal });
      return { plugins: items.map(({ name = '' }) => ({ name })) };
    } catch (error) {
      throw wrapCause('failed to list sidecar plugins from reposerver', error);
    }
  }
}

/** An override in the form that it has in the settings. */
function overrideMessage(override: ResourceOverride): messages.ResourceOverride {
  const { HealthLua, UseOpenLibs, Actions, KnownTypeFields } = override;
  return {
    ...(HealthLua !== '' && { 'health.lua': HealthLua }),
    ...(UseOpenLibs && { 'health.lua.useOpenLibs': UseOpenLibs }),
    ...(Actions !== '' && { actions: Actions }),
    ignoreDifferences: stringifyYaml(override.IgnoreDifferences),
    ignoreResourceUpdates: stringifyYaml(override.IgnoreResourceUpdates),
    ...(KnownTypeFields && { knownTypeFields: KnownTypeFields }),
  };
}

/** The connectors to choose from, without their configuration. */
function dexConfigOf({ dexConfig, dexAuthConnectorId }: ServerSettings): messages.DexConfig | undefined {
  if (dexConfig === '') return undefined;
  try {
    return { ...decodeYaml(dexConfig, DEX_CONFIG), dexAuthConnectorID: dexAuthConnectorId };
  } catch {
    // A broken setting has been logged. The page then offers no single sign-on.
    return undefined;
  }
}

/** What a client needs to log in by itself: everything but the secret of the server. */
function oidcConfigOf({ oidcConfig }: ServerSettings): messages.OIDCConfig | undefined {
  if (oidcConfig === undefined) return undefined;
  const { name, issuer, clientID, cliClientID, requestedScopes, requestedIDTokenClaims } = oidcConfig;
  return {
    ...(name !== undefined && { name }),
    ...(issuer !== undefined && { issuer }),
    ...(clientID !== undefined && { clientID }),
    ...(cliClientID !== undefined && { cliClientID }),
    ...(requestedScopes && { scopes: requestedScopes }),
    ...(requestedIDTokenClaims && { idTokenClaims: Object.fromEntries(requestedIDTokenClaims) }),
    enablePKCEAuthentication: oidcConfig.enablePKCEAuthentication ?? false,
  };
}
