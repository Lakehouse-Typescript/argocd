/** Random contents of `argocd-cm` and `argocd-secret`: good values, odd ones and broken ones. */
import type { Random } from '../support/conformance.ts';
import type { World } from './fake-source.ts';

const FLAGS = ['true', 'false', 'True', '1', 'yes', ' true', ''];
const LISTS = ['a, b', 'a,,b', '', ',', 'example.com/x,b*', 'a'];
const NUMBERS = ['5', '0', '-3', '010', '1.5', 'many', '', ' 7', '+8', '99999999999999999999'];
const DURATIONS = ['1h', '30m', '10s', '2d', '90', '-1h', '1h30m', '', '1.5h', 'never'];
const BROKEN_YAML = ['- a\n b: c\n', '"x', 'x: [1', 'x: 1\nx: 2\n'];
const WRONG_YAML = ['5', 'text', '- 1\n- x: y\n', 'a: b\n', 'null', '', '[]', '{}'];

const FILTERS = [
  '- apiGroups: ["*"]\n  kinds: ["Secret"]\n  clusters: ["https://a.example.com"]\n',
  '- apiGroups: [""]\n  kinds: ["Event", "Pod"]\n- apiGroups: ["apps", "*.example.com"]\n',
  '- kinds: ["*"]\n  selector: app=x\n',
  '- apiGroups: [apps]\n  kinds: [Deployment]\n  selector: "tier in (a, b)"\n',
  '- apiGroups: [apps]\n  kinds: [Deployment]\n  selector: "a in ("\n',
  '- kind: Pod\n',
];
const LINKS = [
  '- url: https://example.com/{{.metadata.name}}\n  title: Logs\n  description: d\n  icon.class: fa-book\n  if: application.spec.project == "a"\n',
  '- url: x\n  title: y\n- url: z\n',
];
const IGNORE = 'jsonPointers:\n- /spec/replicas\njqPathExpressions:\n- .spec.x\nmanagedFieldsManagers: [a]\n';
const OVERRIDES = [
  'apps/Deployment:\n  health.lua: |\n    return {}\n  health.lua.useOpenLibs: true\n  ignoreDifferences: |\n    jsonPointers:\n    - /spec/replicas\n',
  '"*.example.com/*":\n  actions: |\n    discovery.lua: return {}\n    definitions:\n    - name: x\n      action.lua: return obj\n  knownTypeFields:\n  - field: spec.x\n    type: core/v1/PodSpec\n',
  'Service:\n  ignoreResourceUpdates: |\n    jsonPointers: [/status]\n',
  'apps/Deployment:\n  ignoreDifferences: "x: [1"\n',
  'all:\n  ignoreDifferences: |\n    managedFieldsManagers: [kube-controller-manager]\n',
];
const TIMES = ['2020-01-01T00:00:00Z', '2020-06-01T12:00:00+02:00', '2020-01-01T00:00:00.5Z', '2020', ''];
const TOKENS = [
  '[{"id":"1","iat":1600000000}]',
  '[{"id":"1","iat":1600000000,"exp":1700000000},{"id":"2","iat":1}]',
  '[]',
  'null',
  '{',
  '',
];
const OIDC = [
  'name: Example\nissuer: https://idp.example.com\nclientID: argo\nclientSecret: $oidc.secret\n',
  'name: Example\nissuer: https://idp.example.com/\nclientID: $oidc.id\nclientSecret: plain\nrequestedScopes: [openid, email]\nallowedAudiences: [a, b]\nenablePKCEAuthentication: true\ncliClientID: cli\n',
  'name: E\nissuer: https://idp.example.com\nclientID: a\nenableUserInfoGroups: true\nuserInfoPath: /userinfo\nuserInfoCacheExpiration: 5m\nrefreshTokenThreshold: 2m\nlogoutURL: https://idp.example.com/logout?x={{token}}\ndomainHint: d\nskipAudienceCheckWhenTokenHasNoAudience: true\n',
  'issuer: https://login.example.com\nclientID: a\nazure:\n  useWorkloadIdentity: true\n  enableUserGroupOverageClaim: true\n  userGroupOverageClaimCacheExpiration: 10m\n  graphApiEndpoint: https://graph.microsoft.us\n',
  'issuer: https://login.example.com\nclientID: a\nazure:\n  enableUserGroupOverageClaim: true\n  graphApiEndpoint: http://evil.example.com\n',
  'issuer: x\nclientID: a\nuserInfoCacheExpiration: soon\nrefreshTokenThreshold: 5\n',
  'name: E\nissuer: https://idp.example.com\nclientID: a\nrequestedIDTokenClaims:\n  groups:\n    essential: true\n    values: [x]\n  email: {}\nrootCA: broken\n',
  'name: E\nissuer: https://idp.example.com\nclientID: a\nclientSecret: $other-secret:key\nallowedAudiences: ["$oidc.id", x]\n',
];
const DEX = [
  'connectors:\n- type: github\n  id: github\n  name: GitHub\n  config:\n    clientID: x\n    clientSecret: $dex.secret\n    orgs:\n    - name: example\n',
  'connectors: []\n',
  'connectors:\n- type: ldap\n  id: 5\n  config:\n    host: x\n- type: saml\n  id: saml\n',
  'staticClients:\n- id: x\n  name: X\n  secret: $dex.secret\n  redirectURIs: [https://x.example.com]\n',
];
const URLS = [
  'https://argocd.example.com',
  'https://argocd.example.com/base/',
  'http://localhost:8080',
  'argocd.example.com',
  'ftp://x',
  '',
  'https://[::1]:8080/a',
  'javascript:alert(1)',
  'https://exa mple.com',
];
const KIND = [
  'Deployment',
  'apps_Deployment',
  'argoproj.io_Rollout',
  '_Service',
  'all',
  'a_b_c',
  '*_Job',
  '',
  'x.*_Y',
];

/** Values for keys with a fixed name. */
const VALUES: Readonly<Record<string, readonly string[]>> = {
  additionalUrls: ['- https://a.example.com\n- https://b.example.com/x\n', '- x\n- 5\n', ...WRONG_YAML],
  'application.allowedNodeLabels': LISTS,
  'application.instanceLabelKey': ['example.com/instance', ''],
  'application.links': [...LINKS, ...WRONG_YAML, ...BROKEN_YAML],
  'application.resourceTrackingMethod': ['label', 'annotation+label', 'other', ''],
  'application.sync.impersonation.enabled': FLAGS,
  'application.sync.impersonation.enforced': FLAGS,
  'application.sync.requireOverridePrivilegeForRevisionSync': FLAGS,
  'cluster.inClusterEnabled': FLAGS,
  'commit.author.email': ['bot@example.com', ''],
  'commit.author.name': ['Bot', ''],
  'dex.auth.connectorId': ['github', 'saml', '5', 'x', ''],
  'dex.config': [...DEX, ...WRONG_YAML, ...BROKEN_YAML],
  'exec.enabled': FLAGS,
  'exec.shells': ['bash', 'a,b', ''],
  'extension.config': ['extensions: []\n', ''],
  'extension.config.metrics': ['connectionTimeout: 1s\n'],
  'ga.anonymizeusers': FLAGS,
  'ga.trackingid': ['UA-1', ''],
  globalProjects: [
    '- projectName: p\n  labelSelector:\n    matchLabels:\n      a: b\n',
    '- projectName: p\n  labelSelector:\n    matchExpressions:\n    - key: a\n      operator: In\n      values: [x]\n',
    ...WRONG_YAML,
    ...BROKEN_YAML,
  ],
  'helm.valuesFileSchemes': ['s3, https', ...LISTS],
  'help.chatText': ['Talk', ''],
  'help.chatUrl': ['https://chat.example.com', ''],
  'help.download.linux-amd64': ['https://d.example.com/a', ''],
  'help.download.darwin-amd64': ['https://d.example.com/b'],
  'help.download.other': ['x'],
  installationID: ['id', ''],
  'kustomize.buildOptions': ['--enable-helm', ''],
  'kustomize.buildOptions.v5': ['--x'],
  'kustomize.path.v5': ['/bin/k5'],
  'kustomize.version.v5': ['/bin/k5b'],
  'kustomize.version.v4': ['/bin/k4'],
  'kustomize.versionv3': ['/bin/k3'],
  'oidc.config': [...OIDC, ...OIDC, ...WRONG_YAML, ...BROKEN_YAML],
  'oidc.tls.insecure.skip.verify': FLAGS,
  passwordPattern: ['^.{4,}$', ''],
  'project.links': LINKS,
  'resource.compareoptions': [
    'ignoreResourceStatusField: none\nignoreAggregatedRoles: true\n',
    'ignoreResourceStatusField: crd\nignoreDifferencesOnResourceUpdates: false\n',
    'ignoreResourceStatusField: off\n',
    'ignoreResourceStatusField: other\n',
    'ignoreResourceStatusField: all\nignoreAggregatedRoles: "yes"\n',
    ...WRONG_YAML,
    ...BROKEN_YAML,
  ],
  'resource.customLabels': LISTS,
  'resource.customizations': [...OVERRIDES, ...OVERRIDES, ...WRONG_YAML, ...BROKEN_YAML],
  'resource.excludeEventLabelKeys': LISTS,
  'resource.exclusions': [...FILTERS, ...WRONG_YAML, ...BROKEN_YAML],
  'resource.ignoreResourceUpdatesEnabled': FLAGS,
  'resource.includeEventLabelKeys': LISTS,
  'resource.inclusions': [...FILTERS, ...WRONG_YAML, ...BROKEN_YAML],
  'resource.links': LINKS,
  'resource.manifest.compression': ['gzip', ''],
  'resource.manifest.compression.enabled': FLAGS,
  'resource.manifest.storage': ['redis', ''],
  'resource.respectRBAC': ['normal', 'strict', 'other', ''],
  'resource.selectors': [...FILTERS, ...WRONG_YAML, ...BROKEN_YAML],
  'resource.sensitive.mask.annotations': LISTS,
  'server.maxPodLogsToRender': NUMBERS,
  'server.rbac.disableApplicationFineGrainedRBACInheritance': FLAGS,
  'server.rbac.rollback.enforce.enable': FLAGS,
  'sourceHydrator.commitMessageTemplate': ['x {{ .a }}', ''],
  'sourceHydrator.readmeMessageTemplate': ['y', ''],
  'statusbadge.enabled': FLAGS,
  'statusbadge.url': ['https://b.example.com', ''],
  'ui.bannercontent': ['hi', ''],
  'ui.bannerpermanent': FLAGS,
  'ui.bannerposition': ['both', 'top', 'x', ''],
  'ui.bannerurl': URLS,
  'ui.cssurl': ['./custom.css', 'https://x/a.css', ''],
  'ui.loginButtonText': ['Log in', ''],
  'ui.view.resources.disabled': FLAGS,
  url: [...URLS, ...URLS.slice(0, 3), ...URLS.slice(0, 3)],
  'users.anonymous.enabled': FLAGS,
  'users.session.duration': DURATIONS,
  'webhook.maxPayloadSizeMB': NUMBERS,
  'webhook.refresh.jitter': DURATIONS,
  'webhook.refresh.jitter.threshold': NUMBERS,
  'kustomize.build': ['x'],
  'accounts.admin': ['login', 'apiKey'],
  'accounts.admin.enabled': FLAGS,
  'accounts.alice': ['login', 'apiKey, login', 'other', ''],
  'accounts.alice.enabled': FLAGS,
  'accounts.bob': ['apiKey', 'login,,x'],
  'accounts.bob.x.y': ['z'],
};
const SECRETS: Readonly<Record<string, readonly string[]>> = {
  'server.secretkey': ['key', '', 'long '.repeat(20)],
  'admin.password': ['$2a$10$x', ''],
  'admin.passwordMtime': TIMES,
  'admin.tokens': TOKENS,
  'admin.enabled': FLAGS,
  'accounts.alice.password': ['$2a$10$y', ''],
  'accounts.alice.passwordMtime': TIMES,
  'accounts.alice.tokens': TOKENS,
  'accounts.bob.tokens': TOKENS,
  'oidc.secret': [' secret\n', 'x'],
  'oidc.id': ['argo'],
  'dex.secret': ['d', ''],
  'webhook.github.secret': ['w1', '$oidc.secret', ' w \n'],
  'webhook.gitlab.secret': ['w2', '$other-secret:key', '$missing'],
  'webhook.dockerhub.secret': ['w3'],
  'webhook.bitbucket.uuid': ['w4'],
  'webhook.bitbucketserver.secret': ['w5'],
  'webhook.gogs.secret': ['w6'],
  'webhook.harbor.secret': ['w7'],
  'webhook.azuredevops.username': ['w8'],
  'webhook.azuredevops.password': ['w9'],
};
const SPLIT_PARTS: Readonly<Record<string, readonly string[]>> = {
  health: ['return {}', ''],
  useOpenLibs: FLAGS,
  actions: ['discovery.lua: return {}\ndefinitions: []\n', '"x'],
  ignoreDifferences: [IGNORE, 'x: [1', '5', ''],
  ignoreResourceUpdates: [IGNORE, 'jsonPointers: 5\n'],
  knownTypeFields: ['- field: a\n  type: b\n', '5', '- 5\n'],
  other: ['x'],
};

/** Settings with a random choice of keys. */
export function randomWorld(random: Random): World {
  const Data: Record<string, string> = {};
  const Secret: Record<string, string> = { 'server.secretkey': 'key' };
  const share = random.pick([0.05, 0.1, 0.3]);
  for (const [key, values] of Object.entries(VALUES))
    if (random.chance(share)) Data[key] = random.pick(values);
  for (const [key, values] of Object.entries(SECRETS))
    if (random.chance(share * 2)) Secret[key] = random.pick(values);
  for (let count = random.int(4); count > 0; count--) {
    const part = random.pick(Object.keys(SPLIT_PARTS));
    const value = random.pick(SPLIT_PARTS[part] ?? ['']);
    if (random.chance(share * 3)) Data[`resource.customizations.${part}.${random.pick(KIND)}`] = value;
  }
  return { Data, Secret, Secrets: { 'other-secret': { key: ' other\n' } } };
}

/** Settings that decide which resources Argo CD looks at. */
export function randomFilters(random: Random): World {
  const Data: Record<string, string> = {};
  for (const key of ['resource.exclusions', 'resource.inclusions', 'resource.selectors'])
    if (random.chance(0.7)) Data[key] = [1, 2].map(() => random.pick(FILTERS)).join('');
  return { Data };
}
