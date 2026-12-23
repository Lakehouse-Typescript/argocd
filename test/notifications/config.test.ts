/** Reading `argocd-notifications-cm` and `argocd-notifications-secret`, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import { conditionType } from '../../src/notifications/config.ts';
import { goMap, goSlice } from '../../src/notifications/go-types.ts';
import { notificationType } from '../../src/notifications/services/notification.ts';
import { originalAnswers } from '../support/conformance.ts';
import { answerOf, apiOf, forOracle, guestbook, type LogLine, ORACLE, type World } from './support.ts';

const CASES: Record<string, Pick<World, 'data' | 'secret'>> = {
  empty: { data: {} },
  'unknown keys': { data: { foo: 'bar', 'foo.bar': '}{', service: '}{', trigger: '}{' } },
  services: {
    data: {
      'service.slack': 'token: $slack-token',
      'service.slack.my-slack': 'token: x\nusername: argo',
      'service.webhook.build':
        'url: https://example.com/$path\nheaders: [{name: $header, value: "a $slack-token b"}]',
    },
    secret: { 'slack-token': 'secret', path: 'x"y\nz', header: 'X-Test' },
  },
  'missing secret': { data: { 'service.slack': 'token: $slack-token' } },
  'service key with too many parts': { data: { 'service.slack.a.b': 'token: x' } },
  'service key without a type': { data: { 'service.': 'token: x' } },
  'unknown service': { data: { 'service.pigeon': 'name: x' } },
  'service with an invalid setting': { data: { 'service.slack': 'channels: x' } },
  'service that is no object': { data: { 'service.slack': '- x' } },
  'service that is invalid YAML': { data: { 'service.slack': 'a: b: c' } },
  'webhook without a URL': { data: { 'service.webhook.x': '{}' } },
  triggers: {
    data: {
      'trigger.on-deployed':
        '- description: d\n  oncePer: app.status.sync.revision\n  send: [a, b]\n  when: app.status.phase in ["x"] # comment\n- when: "true"\n  send: [c]',
      'trigger.a.b.c': '- when: "false"',
      'trigger.none': '',
    },
  },
  'trigger that is no list': { data: { 'trigger.x': 'when: "true"' } },
  'trigger with a number': { data: { 'trigger.x': '- when: 5\n  send: [1, true]' } },
  'trigger with an object': { data: { 'trigger.x': '- when: {a: b}' } },
  'invalid condition': { data: { 'trigger.x': '- when: "a =="' } },
  'invalid oncePer': { data: { 'trigger.x': '- when: "true"\n  oncePer: "a =="' } },
  templates: {
    data: {
      'template.all.in-one':
        'message: m {{.app.metadata.name}}\nemail: {subject: s, body: b}\nslack: {attachments: "[]", blocks: "[]", groupingKey: g, notifyBroadcast: true, deliveryPolicy: Update}\nwebhook: {build: {method: POST, path: /p, body: b}, other: {}}\nteams: {title: t, facts: "[]", themeColor: "#000"}\n',
      'template.more':
        'github: {status: {state: s, label: l, targetURL: t}, deployment: {state: s, environment: e, requiredContexts: [], autoMerge: false}, checkRun: {name: n, output: {title: t}}, repositoryDispatch: {event_type: e}}\nopsgenie: {description: d, priority: P1, visibleTo: [{id: x, type: user}], details: {a: b}, tags: [t]}\nalertmanager: {labels: {a: b}, annotations: {c: d}, generatorURL: u}\ngrafana: {}',
      'template.others':
        'googlechat: {cards: "- header: {title: t}", threadKey: k}\npagerduty: {title: t, body: b, urgency: high, priorityId: p}\npagerdutyv2: {summary: s, severity: critical, source: x}\nnewrelic: {revision: r, user: u}\nrocketchat: {emoji: e}\nmattermost: {attachments: a}\nawssqs: {messageAttributes: {a: b}}\ngcppubsub: {attributes: {a: b}}\nteams-workflows: {title: t, themeColor: Good}',
      'template.empty': '',
      'template.null': 'null',
    },
  },
  'template with an unknown policy': { data: { 'template.x': 'slack: {deliveryPolicy: Nope}' } },
  'template with a wrong type': { data: { 'template.x': 'email: [a]' } },
  'template with a wrong field type': { data: { 'template.x': 'slack: {notifyBroadcast: [1]}' } },
  'template that does not parse': { data: { 'template.x': 'message: "{{ .a "' } },
  'template with an unknown function': { data: { 'template.x': 'message: "{{ foo .a }}"' } },
  'template with env': { data: { 'template.x': 'message: "{{ env .a }}"' } },
  subscriptions: {
    data: {
      subscriptions:
        '- recipients: [slack:test, webhook:github:x]\n  triggers: [on-a, on-b]\n  selector: test=true,env in (a, b)\n- recipients: [email:a@example.com]\n- {}',
      defaultTriggers: '- on-a\n- on-b',
      'defaultTriggers.slack': '- on-c',
      'defaultTriggers.a.b': '[]',
      context: 'argocdUrl: https://example.com\nnumber: 5\nflag: true',
    },
  },
  'invalid subscriptions': { data: { subscriptions: '- recipients: x' } },
  'invalid selector': { data: { subscriptions: '- selector: "a in b"' } },
  'subscription with a number': { data: { subscriptions: '- selector: 5\n  triggers: [1]' } },
  'invalid default triggers': { data: { defaultTriggers: 'a: b' } },
  'invalid default triggers of a service': { data: { 'defaultTriggers.slack': 'a: b' } },
  'invalid context': { data: { context: '- a' } },
  'context with an object': { data: { context: 'a: {b: c}' } },
  legacy: {
    data: {
      'config.yaml':
        'triggers:\n  - name: on-sync-succeeded\n    condition: app.status.operationState.phase in ["Succeeded"]\n    template: app-sync-succeeded\n    enabled: true\n  - name: on-other\n    condition: "false"\n    description: d\n  - name: on-known\n    template: changed\ntemplates:\n  - name: app-sync-succeeded\n    subject: Application {{.app.metadata.name}}\n    body: body {{.context.argocdUrl}}\n    slack: {attachments: "[]"}\n  - name: only\n    message: m\n    email: {subject: x, body: b}\n    subject: z\ncontext: {argocdUrl: my-argocd-url}\nsubscriptions:\n  - recipients: [slack:test]\n    trigger: x\n    triggers: [on-x]\n    selector: a=b\n',
      'trigger.on-known': '- when: "true"\n  send: [a]\n  oncePer: b\n- when: "false"',
      'template.only': 'message: old\nslack: {blocks: "[]"}',
      context: 'argocdUrl: old\nother: x',
      defaultTriggers: '[first]',
      subscriptions: '- recipients: [email:x]',
    },
    secret: {
      'notifiers.yaml':
        'email: {host: smtp.example.com, port: 587, from: a@example.com}\nslack: {token: x}\nopsgenie: {apiUrl: a, apiKeys: {t: k}}\ngrafana: {apiUrl: http://example.com, apiKey: k}\nwebhook:\n  - name: build\n    url: http://example.com\n    headers: [{name: a, value: b}]\n    basicAuth: {username: u, password: p}\n',
    },
  },
  'legacy without content': { data: { 'config.yaml': '' }, secret: { 'notifiers.yaml': '' } },
  'legacy with null': { data: { 'config.yaml': 'null' }, secret: { 'notifiers.yaml': 'null' } },
  'legacy with invalid services': { data: {}, secret: { 'notifiers.yaml': 'webhook: x' } },
  'legacy with an invalid service': { data: {}, secret: { 'notifiers.yaml': 'slack: {channels: 5}' } },
  'legacy with an invalid trigger': { data: { 'config.yaml': 'triggers: [{name: [x]}]' } },
  'legacy with an invalid subscription': { data: { 'config.yaml': 'subscriptions: [{selector: "a in b"}]' } },
};

/** Cases with another wording of the same problem. */
const OTHER_ERRORS: Record<string, string> = {
  // The settings of old services are only read when the service is created, like those of new ones.
  'legacy with invalid services':
    'error unmarshaling legacy services config: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go struct field .webhook of type []interface {}',
  'legacy with an invalid service':
    'error unmarshaling JSON: while decoding JSON: json: cannot unmarshal number into Go struct field .channels of type []string',
  // The messages of src/kube/selector.ts are a little different.
  'invalid selector': "error unmarshaling JSON: while decoding JSON: found 'b', expected: '('",
  'legacy with an invalid subscription':
    "error in unmarshaling legacy config: error unmarshaling JSON: while decoding JSON: found 'b', expected: '('",
};

/** What the oracle shows of the settings. */
async function describeConfig(world: World): Promise<unknown> {
  const logs: LogLine[] = [];
  const { config, services } = apiOf(world, { logs });
  return {
    services: [...services.keys()].sort(),
    triggers: parseJson(goMap(goSlice(conditionType)).write(config.triggers)),
    templates: parseJson(goMap(notificationType).write(config.templates)),
    subscriptions: config.subscriptions.map(({ recipients, triggers, selector }) => ({
      recipients,
      triggers,
      selector: selector.toString(),
    })),
    defaultTriggers: config.defaultTriggers,
    serviceDefaultTriggers: Object.fromEntries(config.serviceDefaultTriggers),
    logs,
  };
}

/** Go tells missing lists from empty ones, which makes no difference here. */
function withoutNil(answer: OracleAnswer | undefined): unknown {
  if (answer?.error !== undefined) return { error: answer.error };
  const text = stringifyJson(answer).replace(/"(\w+)":null/g, '"$1":[]');
  return parseJson(text);
}

describe('the settings of notifications', () => {
  const names = Object.keys(CASES);
  const worlds = Object.values(CASES).map((config) => ({ ...config, app: guestbook }));
  const expected = originalAnswers(
    'notifications/config',
    worlds.map((world) => ({ op: 'config', p: forOracle(world) })),
    ORACLE,
  );
  for (const [index, name] of names.entries()) {
    it(name, async () => {
      const world = worlds[index];
      assert.ok(world);
      const other = OTHER_ERRORS[name];
      const answer = other === undefined ? withoutNil(expected[index]) : { error: other };
      assert.deepEqual(await answerOf(() => describeConfig(world)), answer);
    });
  }
});
