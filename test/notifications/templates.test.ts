/** Templates of all services, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { notificationType } from '../../src/notifications/services/notification.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import {
  answerOf,
  apiOf,
  appOf,
  CONTEXT,
  forOracle,
  guestbook,
  ORACLE,
  surroundings,
  type World,
} from './support.ts';

/** Texts for the field `message`. */
const MESSAGES = [
  'plain',
  '{{.app.metadata.name}} is {{.app.status.health.status}}',
  '{{.app.metadata.generation}} {{printf "%d %v" .app.metadata.generation .app.status.operationState.operation.retry.limit}}',
  '{{.app.missing}} {{.app.metadata.labels}}',
  '{{.app.missing.more}}',
  '{{.app.status.operationState | toJson}}',
  '{{.context.argocdUrl}}/applications/{{.app.metadata.name}} {{.context.missing}} {{.context.limit}} {{.context}}',
  '{{.serviceType}} {{.recipient}} {{.context.notificationType}}',
  '{{.secrets.token}} {{.secrets.token | toString}} {{.secrets.missing}} {{len .secrets.token}}',
  '{{.appProject.metadata.annotations.channel}} {{.appProject.metadata.generation}} {{.appProject.kind}}',
  '{{(call .repo.GetCommitMetadata .app.status.sync.revision).Message}}',
  '{{(call .repo.GetCommitMetadata .app.status.sync.revision)}}',
  '{{with call .repo.GetCommitMetadata "none"}}{{.Date}} {{.Tags}}{{end}}',
  '{{with call .repo.GetCommitMetadata .app.status.sync.revision}}{{.Author}} {{.Date.Format "Jan 2"}} {{range .Tags}}<{{.}}>{{end}} {{.Nope}}{{end}}',
  '{{(call .repo.GetCommitMetadata "unknown").Message}}',
  '{{call .repo.GetCommitMetadata}}',
  '{{(call .repo.GetAppDetails).Type}} {{(call .repo.GetAppDetails).Helm.GetParameterValueByName "replicas"}}',
  '{{with (call .repo.GetAppDetails).Helm}}{{.HelmAppSpec.Name}} {{range .HelmAppSpec.Parameters}}{{.Name}}={{.Value}} {{end}}{{.GetFileParameterPathByName "config"}}{{.HelmParameterOverrides}}{{.HelmAppSpec.ValueFiles}}{{end}}',
  '{{(call .repo.GetAppDetails).Kustomize}} {{(call .repo.GetAppDetails).Directory}}',
  '{{(call .repo.GetAppDetails).Kustomize.Images}}',
  '{{call .repo.FullNameByRepoURL .app.spec.source.repoURL}} {{call .repo.RepoURLToHTTPS "git@github.com:a/b.git"}} {{call .repo.QueryEscape "a b"}}',
  '{{(call .time.Parse .app.status.operationState.startedAt).Year}} {{call .time.Parse "nonsense"}}',
  '{{(call .time.Parse .app.status.operationState.startedAt).Format .time.RFC1123}}',
  '{{call .strings.ToUpper "aß"}} {{call .strings.ReplaceAll "a.b" "." "-"}} {{call .strings.ToLower "ABÇ"}}',
  '{{env "HOME"}}',
  '{{getHostByName "localhost"}}',
  '{{.app.metadata.annotations.note}} {{.app.metadata.annotations.note | quote}} {{.app.metadata.annotations.note | toJson}}',
  '{{range $k, $v := .app.metadata.labels}}{{$k}}={{$v}};{{end}}',
  '{{fail "stop"}}',
  '{{index .app.spec "source"}}',
  '{{if eq .app.status.sync.status "Synced"}}yes{{else}}no{{end}}',
  '{{.app.metadata.name | upper | repeat 2 | trunc 12}} {{"b" | default "a"}} {{regexReplaceAll "o+" .app.metadata.name "0"}}',
];

const APP = '{{.app.metadata.name}}';
const NOTE = '{{.app.metadata.annotations.note}}';

/** Whole templates in YAML. */
const TEMPLATES: Record<string, string> = {
  slack: `message: m\nslack:\n  username: u-${APP}\n  icon: ':x:'\n  attachments: '[{"title": "${APP}", "color": "#fff"}]'\n  blocks: '[{"type": "divider"}]'\n  groupingKey: "{{.app.status.sync.revision}}"\n  notifyBroadcast: true\n  deliveryPolicy: PostAndUpdate`,
  'slack with little': 'slack: {}',
  email: `message: m\nemail: {subject: "s ${APP}", body: "<b>${APP}</b>"}`,
  'email with a message only': `message: m\nemail: {subject: "s ${APP}"}`,
  mattermost: `message: m\nmattermost: {attachments: '[{"title": "${APP}"}]'}`,
  rocketchat: `message: m\nrocketchat: {attachments: '[{"title": "${APP}"}]'}`,
  webhook: `webhook:\n  a: {method: POST, path: "/${APP}", body: '{"a": {{toJson .app.metadata.annotations.note}}}'}\n  b: {}\n  c: {method: "{{fail}}"}`,
  teams: `message: m\nteams:\n  template: '${APP}'\n  title: t ${APP}\n  summary: s\n  text: x ${NOTE}\n  themeColor: '#000080'\n  facts: '[{"name": "a", "value": "${APP}"}]'\n  sections: '[{"facts": []}]'\n  potentialAction: '[{"@type":"OpenUri"}]'`,
  'teams-workflows': `message: m\nteams-workflows:\n  title: t ${APP}\n  summary: s\n  text: x\n  themeColor: Good\n  facts: '[{"name": "a", "value": "${APP}"}]'\n  sections: '[{"facts": []}]'\n  potentialAction: '[{"@type":"OpenUri"}]'\n  adaptiveCard: '{"a": 1}'`,
  opsgenie: `message: m\nopsgenie:\n  description: d ${APP}\n  priority: P1\n  alias: a ${APP}\n  note: n ${APP}\n  actions: [x, "${APP}"]\n  tags: ["${APP}", b]\n  details: {a: "${APP}", "b": c}\n  visibleTo: [{id: "${APP}", type: user}, {name: "n", type: team}]\n  entity: e ${APP}\n  user: u ${APP}`,
  'opsgenie with little': 'opsgenie: {description: d}',
  'opsgenie without a description': 'opsgenie: {priority: P1}',
  github: `message: m\ngithub:\n  status: {state: success, label: "l/${APP}", targetURL: "{{.context.argocdUrl}}/x"}`,
  'github with other paths': `github:\n  repoURLPath: "{{.app.spec.source.repoURL}}"\n  revisionPath: "{{.app.status.sync.revision}}"\n  deployment: {state: success, environment: "e-${APP}", environmentURL: "u", logURL: "l", requiredContexts: [a], autoMerge: false, transientEnvironment: true, reference: v1.0.0}`,
  'github with defaults': `github:\n  deployment: {state: success}`,
  'github comments': `github:\n  pullRequestComment: {content: "c ${APP}", commentTag: "x/y"}`,
  'github comments without a tag': `github:\n  pullRequestComment: {content: "c ${APP}"}`,
  'github checks': `github:\n  checkRun: {name: "n ${APP}", details_url: d, status: completed, conclusion: success, started_at: "2024-01-01T00:00:00Z", completed_at: "", output: {title: "t ${APP}", summary: s, text: x}}`,
  'github checks without output': `github:\n  checkRun: {name: "n ${APP}"}`,
  'github events': `github:\n  repositoryDispatch: {event_type: "e-${APP}", client_payload: '{"a": "${APP}"}'}`,
  alertmanager: `message: m\nalertmanager:\n  labels: {fault_priority: P5, app: "${APP}"}\n  annotations: {description: "d ${APP}"}\n  generatorURL: "{{.context.argocdUrl}}/x"\n  startsAt: "2024-01-01T00:00:00Z"`,
  'alertmanager without a time': `alertmanager: {labels: {a: b}}`,
  googlechat: `message: m\ngooglechat:\n  cards: |\n    - header:\n        title: "${APP}"\n      sections:\n        - widgets:\n            - textParagraph: {text: "x"}\n            - keyValue: {topLabel: l, content: "${APP}"}\n  cardsV2: |\n    - header: {title: "${APP}"}\n  threadKey: "k-${APP}"`,
  'googlechat with invalid cards': `googlechat: {cards: "}{"}`,
  pagerduty: `pagerduty: {title: "t ${APP}", body: "b ${APP}", urgency: high, priorityId: p}`,
  pagerdutyv2: `message: m\npagerdutyv2: {summary: "s ${APP}", severity: critical, source: "${APP}", component: c, group: g, class: k, url: "{{.context.argocdUrl}}", dedupKey: d}`,
  newrelic: `message: m\nnewrelic: {revision: "{{.app.status.sync.revision}}", changelog: "c ${APP}", description: d, user: "u ${APP}"}`,
  awssqs: `message: m\nawssqs: {messageAttributes: {a: "${APP}"}}`,
  'awssqs with a group': `message: m\nawssqs: {messageGroupId: "g-${APP}", messageAttributes: {}}`,
  gcppubsub: `message: m\ngcppubsub: {attributes: {a: "${APP}", b: "c"}}`,
  'failing part': `message: m\nemail: {subject: "{{fail \\"no\\"}}"}`,
};

const base = { ...surroundings, app: guestbook };

interface Case {
  name: string;
  world: World;
  templates: string[];
  service: string;
  recipient: string;
}

const caseOf = (name: string, templates: Record<string, string>, more: Partial<World> = {}): Case => ({
  name,
  world: {
    ...base,
    data: {
      context: CONTEXT,
      ...Object.fromEntries(Object.entries(templates).map(([key, value]) => [`template.${key}`, value])),
    },
    ...more,
  },
  templates: Object.keys(templates),
  service: 'slack',
  recipient: 'my-channel',
});

const message = (text: string): Record<string, string> => ({ t: `message: ${JSON.stringify(text)}` });

function randomMerge(random: Random, index: number): Case {
  const names = Object.keys(TEMPLATES).filter(
    (name) => !name.startsWith('failing') && !name.includes('invalid'),
  );
  const picked = Array.from({ length: 2 + random.int(3) }, (_, position) => {
    const parts = Array.from({ length: 1 + random.int(2) }, () => TEMPLATES[random.pick(names)] ?? '');
    const lines = new Map(parts.flatMap(splitParts));
    return [`t${position}`, [...lines.values()].join('\n')] as const;
  });
  return caseOf(`merge ${index}`, Object.fromEntries(picked));
}

/** The parts of a template by their key. */
const splitParts = (yaml: string): [key: string, part: string][] =>
  yaml.split(/\n(?=[a-z])/).map((part) => [part.split(':', 1).join(), part]);

/** Alerts start at the time of the test, and `localhost` may be an IPv6 address. */
const comparable = ({ result, error }: OracleAnswer = {}): OracleAnswer =>
  typeof result === 'string'
    ? { result: result.replace(/("startsAt":")[^"]*/, '$1').replace('"::1"', '"127.0.0.1"') }
    : { ...(error ? { error } : {}) };

describe('templates', () => {
  const random = new Random(SEED);
  const cases = [
    ...MESSAGES.map((text) => caseOf(`message: ${text}`, message(text))),
    ...Object.entries(TEMPLATES).map(([name, yaml]) => caseOf(name, { t: yaml })),
    caseOf('self-service', message('{{.secrets}} {{.secrets.token}} {{.context.a}}'), { selfService: true }),
    caseOf('no project', message('{{.appProject}} {{.appProject.metadata}}'), { projects: {} }),
    caseOf(
      'images',
      message('{{(call .repo.GetAppDetails).Kustomize.Images}} {{(call .repo.GetAppDetails).Helm}}'),
      {
        details: { type: 'Kustomize', kustomize: { images: ['a:1'] } },
      },
    ),
    caseOf(
      'directories',
      message('{{if (call .repo.GetAppDetails).Directory}}yes{{end}} {{(call .repo.GetAppDetails).Helm}}'),
      {
        details: { type: 'Directory', directory: {} },
      },
    ),
    caseOf(
      'other context',
      {},
      { data: { context: 'notificationType: x', 'template.t': 'message: "{{.context.notificationType}}"' } },
    ),
    caseOf('messages of several templates', { a: 'message: a', b: 'slack: {icon: x}', c: 'message: c' }),
    ...Array.from({ length: 60 }, (_, index) => randomMerge(random, index)),
  ];
  const expected = originalAnswers(
    'notifications/templates',
    cases.map(({ world, templates, service, recipient }) => ({
      op: 'format',
      p: { world: forOracle(world), templates, service, recipient },
    })),
    ORACLE,
  );
  for (const [index, { name, world, templates, service, recipient }] of cases.entries()) {
    it(name, async () => {
      const answer = await answerOf(async () => {
        const destination = { service, recipient };
        const signal = AbortSignal.timeout(5000);
        return notificationType.write(
          await apiOf(world).format(appOf(world), templates, destination, signal),
        );
      });
      assert.deepEqual(comparable(answer), comparable(expected[index]));
    });
  }

  it('rejects an unknown template', async () => {
    const world = { data: {}, app: guestbook };
    const destination = { service: 'x', recipient: '' };
    await assert.rejects(apiOf(world).format(appOf(world), ['t'], destination, AbortSignal.timeout(5000)), {
      message: "template 't' is not supported",
    });
  });
});
