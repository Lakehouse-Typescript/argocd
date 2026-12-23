/** Random settings, compared with what the settings manager of the original reads from them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareStrings, getObject, isObject, type JsonObject, own } from '../../src/json/index.ts';
import { silentLogger } from '../../src/log.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { validateOidcConfig, validateOidcConfigWithSecrets } from '../../src/settings/oidc-config.ts';
import type { ServerSettings } from '../../src/settings/server-settings.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { FakeSource, objectsOf, type World } from './fake-source.ts';
import { compact, outcome } from './recorded.ts';
import { randomFilters, randomWorld } from './settings-world.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';
const random = new Random(SEED);

/** The answers of the original for many inputs, asked for in groups. */
function manyAnswers(name: string, op: string, inputs: readonly unknown[]): JsonObject[] {
  const groups = Array.from({ length: Math.ceil(inputs.length / 200) }, (_, index) =>
    inputs.slice(index * 200, (index + 1) * 200),
  );
  const answers = originalAnswers(
    `settings/${name}`,
    groups.map((Items) => ({ op: 'many', p: { Op: op, Items } })),
    ORACLE,
  );
  return answers.flatMap(({ result, error }) => {
    assert.equal(error, undefined);
    return result as JsonObject[];
  });
}

async function withManager<T>(world: World, work: (manager: SettingsManager) => T): Promise<T> {
  const source = new FakeSource(objectsOf(world));
  const manager = await SettingsManager.open(source, { logger: silentLogger });
  try {
    return work(manager);
  } finally {
    await manager.close();
  }
}

/** The value, or its error as the oracle shows it. */
function answerOf(read: () => unknown): unknown {
  const [value, error] = outcome(read);
  return error === '' ? value : { error };
}

const DETAILS =
  /(error converting YAML to JSON: |error parsing resource selector "[^"]*": ).*|invalid JSON$|unexpected end of JSON input$/s;

/** The parsers of the original have their own words for broken input; what is around them must be the same. */
const withoutParserDetails = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutParserDetails);
  if (typeof value === 'string') return value.replace(DETAILS, '$1…');
  if (!isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutParserDetails(item)]));
};

function check(ours: unknown, theirs: unknown, world: unknown): void {
  assert.deepEqual(
    withoutParserDetails(compact(ours)),
    withoutParserDetails(compact(theirs)),
    JSON.stringify(world, undefined, 1),
  );
}

test('all getters answer like the original', async () => {
  const worlds = Array.from({ length: 1000 }, () => randomWorld(random));
  const answers = manyAnswers('getters', 'settings', worlds);
  for (const [index, world] of worlds.entries()) {
    const theirs = answers[index]?.['result'] as JsonObject;
    // What the filter does is compared below.
    if (own(theirs['resourcesFilter'], 'error') === undefined) theirs['resourcesFilter'] = undefined;
    const ours = await withManager(world, gettersOf);
    for (const key of Object.keys(theirs)) {
      if (IN_RANDOM_ORDER.has(key) && own(ours[key], 'error') && own(theirs[key], 'error')) continue;
      check({ [key]: sorted(ours[key]) }, { [key]: sorted(theirs[key]) }, world);
    }
  }
});

/** The original goes through these in random order, so that any one of several errors can come first. */
const IN_RANDOM_ORDER = new Set([
  'resourceOverrides',
  'ignoreResourceUpdatesOverrides',
  'kustomizeSettings',
  'accounts',
]);

/** Brings `Versions` in order and times into one zone. */
function sorted(value: unknown): unknown {
  if (!isObject(value)) return value;
  const versions = value['Versions'];
  if (Array.isArray(versions))
    return { ...value, Versions: versions.toSorted((a, b) => compareStrings(a.Name, b.Name)) };
  const time = value['PasswordMtime'];
  if (typeof time === 'string') return { ...value, PasswordMtime: Date.parse(time) };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sorted(item)]));
}

function gettersOf(manager: SettingsManager): JsonObject {
  const readers: Record<string, () => unknown> = {
    accounts: () =>
      Object.fromEntries(
        [...manager.getAccounts()].map(([name, account]) => [
          name,
          {
            PasswordHash: account.passwordHash,
            PasswordMtime: account.passwordMtime?.toISOString(),
            Enabled: account.enabled,
            Capabilities: account.capabilities,
            Tokens: account.tokens.map(({ id, issuedAt, expiresAt }) => ({
              id,
              iat: issuedAt,
              exp: expiresAt,
            })),
          },
        ]),
      ),
    allowedNodeLabels: () => manager.getAllowedNodeLabels(),
    appInstanceLabelKey: () => manager.getAppInstanceLabelKey(),
    applicationFineGrainedRbacInheritanceDisabled: () =>
      manager.isApplicationFineGrainedRbacInheritanceDisabled(),
    commitAuthorEmail: () => manager.getCommitAuthorEmail(),
    commitAuthorName: () => manager.getCommitAuthorName(),
    deepLinks: () =>
      manager
        .getDeepLinks('application')
        .map(({ iconClass, condition, ...link }) => ({ ...link, 'icon.class': iconClass, if: condition })),
    enabledSourceTypes: () => manager.getEnabledSourceTypes(),
    excludeEventLabelKeys: () => manager.getExcludeEventLabelKeys(),
    globalProjectsSettings: () => manager.getGlobalProjectsSettings(),
    googleAnalytics: () => manager.getGoogleAnalytics(),
    helmSettings: () => manager.getHelmSettings(),
    help: () => {
      const { binaryUrls, ...help } = manager.getHelp();
      return { ...help, binaryUrl: Object.fromEntries(binaryUrls) };
    },
    hydratorReadmeTemplate: () => manager.getHydratorReadmeTemplate(),
    ignoreResourceUpdatesEnabled: () => manager.isIgnoreResourceUpdatesEnabled(),
    ignoreResourceUpdatesOverrides: () => overridesOf(manager.getIgnoreResourceUpdatesOverrides()),
    impersonationEnabled: () => manager.isImpersonationEnabled(),
    impersonationEnforced: () => manager.isImpersonationEnforced(),
    inClusterEnabled: () => manager.isInClusterEnabled(),
    includeEventLabelKeys: () => manager.getIncludeEventLabelKeys(),
    installationId: () => manager.getInstallationId(),
    kustomizeSettings: () => manager.getKustomizeSettings(),
    manifestCompression: () => manager.getManifestCompression(),
    manifestCompressionEnabled: () => manager.isManifestCompressionEnabled(),
    manifestStorage: () => manager.getManifestStorage(),
    maxPodLogsToRender: () => manager.getMaxPodLogsToRender(),
    maxWebhookPayloadSize: () => manager.getMaxWebhookPayloadSize(),
    passwordPattern: () => manager.getPasswordPattern(),
    requireOverridePrivilegeForRevisionSync: () => manager.isOverridePrivilegeRequiredForRevisionSync(),
    resourceCompareOptions: () => manager.getResourceCompareOptions(),
    resourceCustomLabels: () => manager.getResourceCustomLabels(),
    resourcesFilter: () => void manager.getResourcesFilter(),
    resourceOverrides: () => overridesOf(manager.getResourceOverrides()),
    respectRbac: () => ['disabled', 'normal', 'strict'].indexOf(manager.getRespectRbac()),
    sensitiveAnnotations: () =>
      Object.fromEntries(manager.getSensitiveAnnotations().map((name) => [name, true])),
    serverRbacRollbackEnforceEnable: () => manager.isRbacRollbackEnforced(),
    sourceHydratorCommitMessageTemplate: () => manager.getSourceHydratorCommitMessageTemplate(),
    trackingMethod: () => manager.getTrackingMethod(),
    webhookRefreshJitter: () => manager.getWebhookRefreshJitterMs(),
    webhookRefreshJitterThreshold: () => manager.getWebhookRefreshJitterThreshold(),
  };
  return Object.fromEntries(Object.entries(readers).map(([name, read]) => [name, answerOf(read)]));
}

const overridesOf = (overrides: ReturnType<SettingsManager['getResourceOverrides']>): JsonObject =>
  Object.fromEntries(overrides);

test('the resources filter selects what the original selects', async () => {
  const groups = ['', 'apps', 'a.example.com', 'events.k8s.io', 'coordination.k8s.io', 'metrics.k8s.io'];
  const kinds = ['Pod', 'Event', 'Secret', 'Deployment', 'Lease', 'PodMetrics'];
  const servers = ['https://a.example.com', 'https://b.example.com', ''];
  const Targets = groups.flatMap((group) =>
    kinds.flatMap((kind) => servers.map((server) => [group, kind, server] as const)),
  );
  const cases = Array.from({ length: 300 }, () => ({ ...randomFilters(random), Targets }));
  const answers = manyAnswers('filter', 'filter', cases);
  for (const [index, input] of cases.entries()) {
    const ours = await withManager(input, (manager) =>
      answerOf(() => {
        const filter = manager.getResourcesFilter();
        return Targets.map((target) => [
          filter.isExcludedResource(...target),
          filter.getLabelSelector(...target),
        ]);
      }),
    );
    check(ours, answers[index]?.['result'] ?? answers[index], input);
  }
});

test('the settings of the server are those of the original', async () => {
  const Requests = [
    ['argocd.example.com', '/x'],
    ['a.example.com', '/base/x?y=z'],
    ['b.example.com', '/'],
    ['localhost:8080', '/'],
  ] as const;
  const cases = Array.from({ length: 1000 }, () => ({ ...randomWorld(random), Requests }));
  const answers = manyAnswers('server', 'argoSettings', cases);
  for (const [index, input] of cases.entries()) {
    const theirs = answers[index]?.['result'] as JsonObject;
    // These are references to secrets; `webhooks` has what they stand for.
    const fields = getObject(theirs, 'settings') ?? {};
    for (const key of Object.keys(fields)) if (key.startsWith('webhook')) delete fields[key];
    const ours = await withManager(input, (manager) => serverSettingsOf(manager, Requests, index < 10));
    // It takes a while to compute, on purpose.
    if (index >= 10) delete theirs['serverEncryptionKey'];
    assert.deepEqual(Object.keys(ours).sort(), Object.keys({ ...ours, ...theirs }).sort());
    for (const key of Object.keys({ ...ours, ...theirs }))
      check({ [key]: ours[key] }, { [key]: theirs[key] }, input);
  }
});

function serverSettingsOf(
  manager: SettingsManager,
  requests: readonly (readonly [host: string, path: string])[],
  withEncryptionKey: boolean,
): JsonObject {
  const [settings, error] = outcome(() => manager.getSettings());
  if (!settings) return { settings: { error } };
  const { webhookSecrets: hooks, oidcTls } = settings;
  // The original shows two of the fields only through other methods.
  const {
    allowedAudiences: _,
    skipAudienceCheckWhenTokenHasNoAudience,
    ...oidcConfig
  } = settings.oidcConfig ?? {};
  const { azure } = oidcConfig;
  return {
    settings: fieldsOf(settings),
    oidcConfig: {
      ...oidcConfig,
      requestedIDTokenClaims: Object.fromEntries(oidcConfig.requestedIDTokenClaims ?? []),
    },
    isSsoConfigured: settings.isSsoConfigured,
    isDexConfigured: settings.isDexConfigured,
    webhooks: [
      hooks.github,
      hooks.dockerHub,
      hooks.gitlab,
      hooks.bitbucketUuid,
      hooks.bitbucketServer,
      hooks.gogs,
      hooks.harbor,
      hooks.azureDevOpsUsername,
      hooks.azureDevOpsPassword,
    ],
    userInfoBaseUrl: settings.userInfoBaseUrl,
    issuerUrl: settings.issuerUrl,
    userInfoGroupsEnabled: oidcConfig.enableUserInfoGroups,
    userInfoPath: oidcConfig.userInfoPath,
    userInfoCacheExpiration: settings.userInfoCacheExpirationMs,
    refreshTokenThreshold: settings.refreshTokenThresholdMs,
    oauth2ClientId: settings.oauth2ClientId,
    oauth2AllowedAudiences: settings.oauth2AllowedAudiences,
    skipAudienceCheckWhenTokenHasNoAudience: skipAudienceCheckWhenTokenHasNoAudience,
    oauth2ClientSecret: settings.oauth2ClientSecret,
    oauth2UsePkce: oidcConfig.enablePKCEAuthentication,
    useAzureWorkloadIdentity: azure?.useWorkloadIdentity,
    azureUserGroupOverageClaimEnabled: azure?.enableUserGroupOverageClaim,
    azureGraphApiEndpoint: settings.azureGraphApiEndpoint,
    azureUserGroupOverageClaimCacheExpiration: settings.azureGroupsCacheExpirationMs,
    ...(oidcTls && {
      oidcTls: { insecure: !oidcTls.rejectUnauthorized, hasRoots: oidcTls.ca !== undefined },
    }),
    redirectUrl: answerOf(() => settings.redirectUrl),
    redirectAdditionalUrls: answerOf(() => settings.additionalRedirectUrls),
    dexRedirectUrl: answerOf(() => settings.dexRedirectUrl),
    dexOAuth2ClientSecret: settings.dexOAuth2ClientSecret,
    ...(withEncryptionKey &&
      settings.hasServerSignature && {
        serverEncryptionKey: settings.serverEncryptionKey.toString('base64'),
      }),
    requests: requests.map(([host, path]) => ({
      redirect: answerOf(() => settings.redirectUrlForRequest(host, path)),
      url: answerOf(() => settings.urlForRequest(host, path)),
    })),
  };
}

const fieldsOf = (settings: ServerSettings): JsonObject => {
  return {
    url: settings.url,
    additionalUrls: settings.additionalUrls,
    statusBadgeEnable: settings.statusBadgeEnabled,
    statusBadgeRootUrl: settings.statusBadgeRootUrl,
    dexConfig: settings.dexConfig,
    dexAuthConnectorID: settings.dexAuthConnectorId,
    oidcConfig: settings.oidcConfigRaw,
    serverSignature: settings.hasServerSignature ? settings.serverSignature.toString('base64') : undefined,
    secrets: Object.fromEntries(settings.secrets),
    userSessionDuration: settings.userSessionDurationMs * 1e6,
    kustomizeBuildOptions: settings.kustomizeBuildOptions,
    anonymousUserEnabled: settings.anonymousUserEnabled,
    uiCssURL: settings.uiCssUrl,
    uiBannerContent: settings.uiBannerContent,
    uiBannerURL: settings.uiBannerUrl,
    uiBannerPermanent: settings.uiBannerPermanent,
    uiBannerPosition: settings.uiBannerPosition,
    uiLoginButtonText: settings.uiLoginButtonText,
    resourceViewEnabled: settings.resourceViewEnabled,
    passwordPattern: settings.passwordPattern,
    binaryUrls: Object.fromEntries(settings.binaryUrls),
    maxPodLogsToRender: settings.maxPodLogsToRender,
    execEnabled: settings.execEnabled,
    execShells: settings.execShells,
    'application.resourceTrackingMethod': settings.trackingMethod,
    oidcTLSInsecureSkipVerify: settings.oidcTlsInsecureSkipVerify,
    extensionConfig: Object.fromEntries(settings.extensionConfig),
    impersonationEnabled: settings.impersonationEnabled,
    requireOverridePrivilegeForRevisionSync: settings.requireOverridePrivilegeForRevisionSync,
  };
};

test('the configuration of a provider is checked like in the original', () => {
  const urls = [
    'https://idp.example.com',
    'http://idp.example.com/x?y',
    'ftp://idp.example.com',
    '://idp.example.com',
    'idp.example.com',
    '/path',
    'https://',
    'https://a b',
    'HTTPS://graph.microsoft.com',
    'https://graph.microsoft.com/v1.0',
    'http://graph.microsoft.com/v1.0',
    'https://graph.microsoft.us:8443',
    'https://graph.microsoft.com.evil.example.com',
    'https://user@graph.microsoft.de/',
    '$oidc.issuer',
  ];
  const field = (name: string, chance: number): string =>
    random.chance(chance) ? `${name}: ${JSON.stringify(random.pick(urls))}\n` : '';
  const configs = Array.from({ length: 400 }, () => {
    const broken = random.pick(['', '- x\n', 'issuer: [1]\n', 'issuer: "x\n', 'azure: x\n', '5']);
    if (random.chance(0.1)) return broken;
    const azure = field('  graphApiEndpoint', 0.6);
    const usual = `name: Example\n${field('issuer', 0.9)}${field('userInfoBaseURL', 0.4)}clientID: argo\n`;
    return usual + (azure === '' ? '' : `azure:\n${azure}`);
  });
  const answers = manyAnswers('oidc-config', 'oidcConfig', configs);
  for (const [index, config] of configs.entries()) {
    const [, message] = outcome(() => validateOidcConfig(config));
    check(message, answers[index]?.['error'] ?? '', config);
  }
});

test('the configuration of a provider is checked with its secrets', () => {
  const secrets = new Map([['oidc-secret:issuer', 'https://example.com']]);
  const configOf = (issuer: string): string => `name: Test\nissuer: ${issuer}\nclientID: test\n`;
  validateOidcConfigWithSecrets(configOf('$oidc-secret:issuer'), secrets, silentLogger);
  for (const issuer of ['://invalid.example.com', '$other'])
    assert.throws(() => validateOidcConfigWithSecrets(configOf(issuer), secrets, silentLogger), {
      message: 'invalid OIDC config',
    });
});
