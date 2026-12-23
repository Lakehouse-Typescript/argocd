/** Notifications for all services over HTTP: settings, templates and the answers of the service. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OracleCall } from '../../scripts/oracle.ts';
import { type FakeResponse, forOracle, type RecordedRequest, serviceName, serviceWorld } from './support.ts';

/** One notification, or several with the same settings. */
export interface ServiceCase {
  name: string;
  /** The key of the settings without `service.`. */
  service: string;
  settings: unknown;
  /** The template; the default is a message. */
  template?: unknown;
  recipient?: string;
  responses?: FakeResponse[];
  /** How often it is sent in addition to the first time. */
  times?: number;
}

const APP = '{{.app.metadata.name}}';
/** Everything that has to be escaped somewhere. */
const TEXT = `hello ${APP} <b> & "q" 'x' ü ✓\nline`;
const json = (value: unknown): string => JSON.stringify(value);
const answer = (value: unknown, status = 200, headers: Record<string, string> = {}): FakeResponse => ({
  status,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: json(value),
});
const FAILURES: FakeResponse[] = [
  { status: 500, body: 'broken' },
  { status: 400, body: '{"error": "bad"}' },
  { status: 401 },
];

/** Cases with every failure as the answer of the service. */
const withFailures = (base: ServiceCase, failures = FAILURES): ServiceCase[] =>
  failures.map((response) => ({
    ...base,
    name: `${base.name}: status ${response.status} ${response.body ?? ''}`.trim(),
    responses: [response],
  }));

const connection = {
  insecureSkipVerify: true,
  maxIdleConns: 5,
  maxIdleConnsPerHost: 2,
  maxConnsPerHost: 3,
  idleConnTimeout: '10s',
};

const slackOk = answer({ ok: true, channel: 'C1', ts: '17.5' });
const slackBlocks = [
  {
    type: 'section',
    text: { type: 'mrkdwn', text: `*${APP}* <b> &` },
    fields: [{ type: 'plain_text', text: 'x' }],
  },
  { type: 'divider' },
  { type: 'header', text: { type: 'plain_text', text: 'h', emoji: true } },
  {
    type: 'context',
    elements: [
      { type: 'mrkdwn', text: 'c' },
      { type: 'image', image_url: 'u', alt_text: 'a' },
    ],
  },
  {
    type: 'actions',
    block_id: 'b',
    elements: [
      {
        type: 'button',
        action_id: 'a',
        text: { type: 'plain_text', text: 'Go' },
        url: 'https://example.com',
        style: 'primary',
      },
    ],
  },
  { type: 'unknown', foo: 'bar', nested: { b: 1, a: [1, 2.5] } },
];
const plain = (text: string): object => ({ type: 'plain_text', text });
const select = { action_id: 'a', placeholder: plain('p'), options: [{ text: plain('x'), value: 'x' }] };
/** Blocks with lists of other elements, and elements that slack-go does not know. */
const moreSlackBlocks = [
  {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: APP, style: { bold: true } },
          { type: 'link', url: 'https://example.com/?a=b&c=d', text: 'l' },
          { type: 'emoji', name: 'rocket', skin_tone: 2 },
          { type: 'user', user_id: 'U1' },
          { type: 'channel', channel_id: 'C1' },
          { type: 'broadcast', range: 'here' },
          { type: 'color', value: '#fff' },
          { type: 'unknown', b: 1, a: 2 },
        ],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        indent: 1,
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'i' }] }],
      },
      { type: 'rich_text_quote', elements: [] },
      { type: 'rich_text_preformatted', border: 1, elements: [{ type: 'text', text: 'c' }] },
      { type: 'unknown', b: 1, a: 2 },
    ],
  },
  { type: 'rich_text', elements: [] },
  {
    type: 'input',
    label: plain('l'),
    element: { type: 'plain_text_input', action_id: 'a', multiline: true },
  },
  { type: 'input', label: plain('l'), element: { type: 'number_input', is_decimal_allowed: false } },
  { type: 'input', label: plain('l'), element: { type: 'checkboxes', options: select.options } },
  { type: 'input', label: plain('l'), optional: true },
  { type: 'section', text: plain('s'), accessory: { type: 'static_select', ...select } },
  { type: 'section', text: plain('s'), accessory: { type: 'multi_users_select', ...select } },
  { type: 'section', text: plain('s'), accessory: { type: 'image', image_url: 'u', alt_text: 'a' } },
  { type: 'section', text: plain('s'), accessory: { type: 'unknown', x: 1 } },
  { type: 'image', image_url: 'u', alt_text: 'a', title: plain('t') },
  { type: 'markdown', text: '**m**' },
  { type: 'video', video_url: 'v', thumbnail_url: 't', alt_text: 'a', title: plain('t') },
  {
    type: 'actions',
    elements: [
      { type: 'overflow', ...select },
      { type: 'datepicker', action_id: 'a' },
    ],
  },
];
const slackAttachments = [
  {
    title: APP,
    title_link: 'https://example.com/?a=b&c=d',
    color: '#18be52',
    fields: [
      { title: 'Sync', value: '{{.app.status.sync.status}}', short: true },
      { title: 'n', value: '1' },
    ],
    mrkdwn_in: ['text'],
    ts: 1234567890,
    unknown: 'x',
  },
];
const slack = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `slack: ${name}`,
  service: 'slack',
  settings: { token: 'xoxb-token' },
  template,
  recipient: `channel-${name}`,
  responses: [slackOk],
  ...more,
});

const SLACK: ServiceCase[] = [
  slack('message', { message: TEXT }),
  slack(
    'options',
    { message: 'm' },
    {
      settings: {
        token: 't',
        username: 'argo',
        icon: ':smile:',
        signingSecret: 's',
        channels: ['a'],
        disableUnfurl: true,
        ...connection,
      },
    },
  ),
  slack('icon address', { message: 'm' }, { settings: { token: 't', icon: 'https://example.com/icon.png' } }),
  slack('invalid icon', { message: 'm' }, { settings: { token: 't', icon: 'nonsense' } }),
  slack('other API', { message: 'm' }, { settings: { token: 't', apiURL: 'https://slack.example.com/api' } }),
  slack(
    'name and icon of the template',
    { message: 'm', slack: { username: `u ${APP}`, icon: ':x:' } },
    {
      settings: { token: 't', username: 'argo', icon: 'https://example.com/icon.png' },
    },
  ),
  slack('attachments', { message: 'm', slack: { attachments: json(slackAttachments) } }),
  slack('blocks', { message: 'm', slack: { blocks: json(slackBlocks) } }),
  slack('more blocks', { message: 'm', slack: { blocks: json(moreSlackBlocks) } }),
  slack('unknown input', {
    message: 'm',
    slack: { blocks: json([{ type: 'input', label: plain('l'), element: { type: 'x' } }]) },
  }),
  slack('unknown action', {
    message: 'm',
    slack: { blocks: json([{ type: 'actions', elements: [{ type: 'x' }] }]) },
  }),
  slack('unknown context', {
    message: 'm',
    slack: { blocks: json([{ type: 'context', elements: [{ type: 'x' }] }]) },
  }),
  slack('no element', {
    message: 'm',
    slack: { blocks: json([{ type: 'input', label: plain('l'), element: null }]) },
  }),
  slack('attachment with blocks', {
    message: 'm',
    slack: { attachments: json([{ color: '#fff', blocks: moreSlackBlocks.slice(0, 5) }]) },
  }),
  slack('empty parts', { slack: {} }),
  slack('invalid attachments', { message: 'm', slack: { attachments: '{"a": ' } }),
  slack('invalid blocks', { message: 'm', slack: { blocks: '[{"type": 5}]' } }),
  slack('broadcast', { message: 'm', slack: { notifyBroadcast: true } }),
  slack('thread', { message: 'm', slack: { groupingKey: 'g', notifyBroadcast: true } }, { times: 2 }),
  slack('update', { message: 'm', slack: { groupingKey: 'g', deliveryPolicy: 'Update' } }, { times: 2 }),
  slack(
    'post and update',
    { message: 'm', slack: { groupingKey: 'g', deliveryPolicy: 'PostAndUpdate' } },
    { times: 2 },
  ),
  slack('update without a thread', { message: 'm', slack: { deliveryPolicy: 'Update' } }, { times: 1 }),
  slack('error', { message: 'm' }, { responses: [answer({ ok: false, error: 'channel_not_found' })] }),
  slack('error without a reason', { message: 'm' }, { responses: [answer({ ok: false })] }),
  slack('other status', { message: 'm' }, { responses: [{ status: 503, body: 'x' }] }),
  slack('no JSON', { message: 'm' }, { responses: [{ status: 200, body: 'x' }] }),
  slack(
    'rate limit',
    { message: 'm' },
    { responses: [{ status: 429, headers: { 'Retry-After': '1' } }, slackOk] },
  ),
];

const teamsParts = {
  title: `title ${APP}`,
  summary: 'summary',
  text: TEXT,
  themeColor: '#000080',
  facts: json([
    { name: 'a', value: APP },
    { name: 'n', value: 5 },
  ]),
  sections: json([{ facts: [{ name: 'x', value: 'y' }], activityTitle: '<t>' }]),
  potentialAction: json([
    { '@type': 'OpenUri', name: 'Open', targets: [{ os: 'default', uri: 'https://example.com' }] },
  ]),
};
const teams = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `teams: ${name}`,
  service: 'teams',
  settings: {
    recipientUrls: { team: 'https://example.webhook.office.com/webhookb2/a@b/IncomingWebhook/c?x=y' },
  },
  template,
  recipient: 'team',
  responses: [{ status: 200, body: '1' }],
  ...more,
});
const TEAMS: ServiceCase[] = [
  teams('message', { message: TEXT }),
  teams('nothing', { teams: {} }),
  teams('all parts', { message: 'm', teams: teamsParts }),
  teams('template', { message: 'm', teams: { template: `{"a": "${APP}"}`, title: 'x' } }),
  teams('invalid facts', { message: 'm', teams: { facts: '{' } }),
  teams('invalid sections', { message: 'm', teams: { sections: '{}' } }),
  teams('invalid actions', { message: 'm', teams: { potentialAction: '5' } }),
  teams('unknown recipient', { message: 'm' }, { recipient: 'other' }),
  teams('error', { message: 'm' }, { responses: [{ status: 200, body: 'Webhook message delivery failed' }] }),
  ...withFailures(teams('failure', { message: 'm' })),
];

const workflows = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `teams-workflows: ${name}`,
  service: 'teams-workflows',
  settings: {
    recipientUrls: {
      team: 'https://default.api.powerplatform.com:443/powerautomate/automations/direct/workflows/a?sig=b',
    },
  },
  template,
  recipient: 'team',
  responses: [{ status: 202 }],
  ...more,
});
const card = {
  type: 'AdaptiveCard',
  version: '1.4',
  body: [
    { type: 'ColumnSet', columns: [{ type: 'Column', items: [{ type: 'Badge', text: APP }] }] },
    { type: 'TextBlock', text: '<x>', wrap: true },
  ],
  actions: [{ type: 'Action.OpenUrl', title: 't', url: 'https://example.com' }],
  unknown: { b: 1, a: 2 },
};
const WORKFLOWS: ServiceCase[] = [
  workflows('message', { message: TEXT }),
  workflows('nothing', { 'teams-workflows': {} }),
  workflows('all parts', { message: 'm', 'teams-workflows': { ...teamsParts, themeColor: 'Good' } }),
  workflows('hex color', { message: 'm', 'teams-workflows': { title: 't', themeColor: '#FF0000' } }),
  ...['Attention', 'Warning', 'Accent', 'Emphasis', 'Default', 'good', 'nope'].map((themeColor) =>
    workflows(`color ${themeColor}`, { 'teams-workflows': { title: 't', text: 'x', themeColor } }),
  ),
  workflows('card', { message: 'm', 'teams-workflows': { adaptiveCard: json(card), title: 'x' } }),
  workflows('other template', { message: 'm', 'teams-workflows': { template: `{"a": "${APP}"}` } }),
  workflows('invalid card', { message: 'm', 'teams-workflows': { adaptiveCard: '{' } }),
  workflows('invalid facts', { message: 'm', 'teams-workflows': { facts: '{' } }),
  workflows('invalid sections', { message: 'm', 'teams-workflows': { sections: '{}' } }),
  workflows('invalid actions', { message: 'm', 'teams-workflows': { potentialAction: '5' } }),
  workflows('sections', {
    'teams-workflows': {
      sections: json([
        {
          facts: [{ name: 'a', value: true }, { value: null }],
          activityTitle: 't',
          activitySubtitle: 's',
          text: 'x',
        },
        {},
      ]),
    },
  }),
  workflows('values of facts', {
    'teams-workflows': {
      facts: json(
        [1, 1.5, 1e21, 1e-7, true, null, '', '<x>', [1, 'a', null], { b: [1], a: { c: null } }, []].map(
          (value) => ({ name: 'n', value }),
        ),
      ),
      sections: json([
        { facts: [{ name: 'n' }, null, 5, { name: 5, value: 'x' }] },
        { facts: 'x' },
        { facts: [] },
        null,
      ]),
    },
  }),
  workflows('facts without names', {
    'teams-workflows': { facts: json([{ value: 'x' }]), sections: json([{ facts: [{ value: 'x' }] }]) },
  }),
  workflows('null for the parts', {
    'teams-workflows': { facts: 'null', sections: 'null', potentialAction: 'null' },
  }),
  workflows('actions', {
    'teams-workflows': {
      potentialAction: json([
        { '@type': 'OpenUri', name: 'a', targets: [{ uri: 'https://example.com/a' }, { uri: 'b' }] },
        { '@type': 'OpenUri', name: 'b' },
        { '@type': 'HttpPOST', name: 'c', target: 'https://example.com' },
        { name: 'd' },
      ]),
    },
  }),
  workflows('unknown recipient', { message: 'm' }, { recipient: 'other' }),
  ...[
    'http://prod.logic.azure.com/x',
    'https://example.com/x',
    'https://a.api.powerplatform.com/x',
    'https://a.powerautomate.com/x',
    'https://flow.microsoft.com/x',
    'nonsense',
    '',
  ].map((url) =>
    workflows(`address ${url}`, { message: 'm' }, { settings: { recipientUrls: { team: url } } }),
  ),
  ...withFailures(workflows('failure', { message: 'm' })),
];

const webhook = (name: string, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `webhook: ${name}`,
  service: 'webhook.build',
  settings: {
    url: 'https://example.com/base/?q=1',
    headers: [
      { name: 'x-custom', value: 'a ' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Accept', value: 'x' },
    ],
    basicAuth: { username: 'user', password: 'pä:ss' },
    retryWaitMin: 1_000_000,
    retryWaitMax: 2_000_000,
    ...connection,
  },
  template: { message: 'm', webhook: { build: { method: 'POST', path: `/api/${APP}?x=y`, body: TEXT } } },
  ...more,
});
const quick = { retryWaitMin: 1_000_000, retryWaitMax: 1_000_000 };
const WEBHOOK: ServiceCase[] = [
  webhook('all parts'),
  webhook('message only', { template: { message: TEXT } }),
  webhook('empty override', { template: { message: 'm', webhook: { build: {} } } }),
  webhook('other override', { template: { message: 'm', webhook: { other: { method: 'PUT', path: 'x' } } } }),
  webhook('GET with a body', { template: { webhook: { build: { method: 'GET', body: 'x' } } } }),
  ...['PUT', 'PATCH', 'DELETE', 'HEAD', 'a b'].map((method) =>
    webhook(`method ${method}`, { template: { webhook: { build: { method, path: 'p' } } } }),
  ),
  ...[
    'https://example.com',
    'https://example.com/',
    'https://example.com:8443//a//',
    'http://example.com/a',
    'https://user:pass@example.com/x',
    'https://example.com/ä ö?x=ü',
    'https://exämple.com/',
    'ftp://example.com',
    'example.com/x',
    '',
    'https://',
  ].map((url) =>
    webhook(`address ${url}`, {
      settings: { url, ...quick, retryMax: 1 },
      template: { webhook: { build: { method: 'POST', path: '/p/ä', body: 'x' } } },
    }),
  ),
  webhook('host header', {
    settings: {
      url: 'https://example.com',
      headers: [
        { name: 'Host', value: 'a.example.com' },
        { name: 'User-Agent', value: 'me' },
      ],
    },
  }),
  webhook('repeated header', {
    settings: {
      url: 'https://example.com',
      headers: [
        { name: 'a', value: '1' },
        { name: 'A', value: '2' },
      ],
    },
  }),
  webhook('invalid header', {
    settings: { url: 'https://example.com', headers: [{ name: 'a b', value: '1' }], ...quick },
  }),
  webhook('invalid header value', {
    settings: { url: 'https://example.com', headers: [{ name: 'a', value: '1\n2' }], ...quick },
  }),
  webhook('retries', { responses: [{ status: 500 }, { status: 502 }, { status: 429 }, { status: 201 }] }),
  webhook('retries that fail', { responses: [{ status: 503, body: 'x' }] }),
  webhook('one retry', {
    settings: { url: 'https://example.com', ...quick, retryMax: 1 },
    responses: [{ status: 500 }],
  }),
  webhook('501', { responses: [{ status: 501, body: 'x' }] }),
  webhook('404', { responses: [{ status: 404, body: 'not here' }] }),
  webhook('redirect 302', { responses: [{ status: 302, headers: { Location: '/other' } }, { status: 200 }] }),
  webhook('redirect 307', {
    responses: [{ status: 307, headers: { Location: 'https://other.example.org/x' } }, { status: 200 }],
  }),
  webhook('redirect 308 to a subdomain', {
    responses: [{ status: 308, headers: { Location: 'https://sub.example.com/x' } }, { status: 200 }],
  }),
  webhook('redirect in a circle', {
    settings: { url: 'https://example.com', ...quick, retryMax: 1 },
    responses: [{ status: 302, headers: { Location: '/x' } }],
  }),
];

const opsgenieParts = {
  description: `d ${APP}`,
  priority: 'P1',
  alias: 'a',
  note: 'n',
  actions: ['x', APP],
  tags: ['t'],
  details: { b: APP, a: '<x>' },
  visibleTo: [
    { id: 'i', type: 'team' },
    { username: 'u', type: 'user' },
    { name: 'n', type: 'team' },
  ],
  entity: 'e',
  user: 'u',
};
const opsgenie = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `opsgenie: ${name}`,
  service: 'opsgenie',
  settings: { apiUrl: 'api.eu.opsgenie.com', apiKeys: { team: 'key', blank: '' } },
  template,
  recipient: 'team',
  responses: [answer({ result: 'Request will be processed', took: 0.1, requestId: 'r' }, 202)],
  ...more,
});
const OPSGENIE: ServiceCase[] = [
  opsgenie('message', { message: TEXT }),
  opsgenie('all parts', { message: 'm', opsgenie: opsgenieParts }),
  opsgenie('description', {
    message: 'm',
    opsgenie: { description: 'd', tags: [], actions: [], details: {}, visibleTo: [] },
  }),
  opsgenie('no description', { message: 'm', opsgenie: { priority: 'P1' } }),
  opsgenie('no message', { opsgenie: { description: 'd' } }),
  opsgenie('unknown recipient', { message: 'm' }, { recipient: 'other' }),
  opsgenie('blank key', { message: 'm' }, { recipient: 'blank' }),
  opsgenie('no address', { message: 'm' }, { settings: { apiKeys: { team: 'k' } } }),
  opsgenie(
    'other host',
    { message: 'm' },
    { settings: { apiUrl: 'opsgenie.example.com', apiKeys: { team: 'k' } } },
  ),
  opsgenie(
    'error',
    { message: 'm' },
    {
      responses: [
        answer({ message: 'no', took: 0.25, requestId: 'r', errors: { b: 'c', a: 'b' } }, 422, {
          'X-Opsgenie-Errortype': 'e',
        }),
      ],
    },
  ),
  opsgenie('error without details', { message: 'm' }, { responses: [{ status: 403, body: 'x' }] }),
];

const pagerduty = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `pagerduty: ${name}`,
  service: 'pagerduty',
  settings: { token: 'token', from: 'a@example.com' },
  template,
  recipient: 'PSERVICE',
  responses: [answer({ incident: { id: 'I' } }, 201)],
  ...more,
});
const pagerdutyParts = { title: `t ${APP}`, body: TEXT, urgency: 'high', priorityId: 'P' };
const event = { summary: `s ${APP}`, severity: 'critical', source: 'x' };
const pagerdutyv2 = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `pagerdutyv2: ${name}`,
  service: 'pagerdutyv2',
  settings: { serviceKeys: { team: 'key' } },
  template,
  recipient: 'team',
  responses: [answer({ status: 'success', message: 'Event processed', dedup_key: 'd' }, 202)],
  ...more,
});
const errorBody = { status: 'invalid event', message: 'Event object is invalid', errors: ['a', 'b', 'c'] };
const PAGERDUTY: ServiceCase[] = [
  pagerduty('all parts', { pagerduty: pagerdutyParts }),
  pagerduty('title', { pagerduty: { title: 't' } }),
  pagerduty(
    'error',
    { pagerduty: { title: 't' } },
    { responses: [answer({ error: { code: 2001, message: 'Invalid', errors: ['a', 'b'] } }, 400)] },
  ),
  pagerduty('error without an object', { pagerduty: { title: 't' } }, { responses: [answer({}, 404)] }),
  pagerduty('error without JSON', { pagerduty: { title: 't' } }, { responses: [{ status: 404, body: 'x' }] }),
  pagerdutyv2('event', { pagerdutyv2: event }),
  pagerdutyv2('all parts', {
    message: 'm',
    pagerdutyv2: {
      ...event,
      component: 'c',
      group: 'g',
      class: 'k',
      url: 'https://example.com/?a&b',
      dedupKey: `d-${APP}`,
    },
  }),
  pagerdutyv2('nothing', { message: 'm' }),
  pagerdutyv2('unknown recipient', { pagerdutyv2: event }, { recipient: 'other' }),
  pagerdutyv2('error', { pagerdutyv2: event }, { responses: [answer(errorBody, 400)] }),
  pagerdutyv2('error without JSON', { pagerdutyv2: event }, { responses: [{ status: 429, body: 'x' }] }),
];

const cards = `- header: {title: "${APP}", subtitle: s, imageUrl: https://example.com/a.png}
  sections:
    - header: h
      widgets:
        - textParagraph: {text: "<b>x</b>"}
        - keyValue: {topLabel: l, content: c, onClick: {openLink: {url: https://example.com}}}
        - buttons: [{textButton: {text: OPEN, onClick: {openLink: {url: https://example.com}}}}]`;
const cardsV2 = `- header: {title: "${APP}"}
  sections:
    - widgets:
        - decoratedText: {topLabel: l, text: t, startIcon: {knownIcon: STAR}}
        - buttonList: {buttons: [{text: Open, onClick: {openLink: {url: https://example.com}}}]}`;
const chat = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `googlechat: ${name}`,
  service: 'googlechat',
  settings: { webhooks: { space: 'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t%3D' } },
  template,
  recipient: 'space',
  responses: [answer({ name: 'x' })],
  ...more,
});
const GOOGLE_CHAT: ServiceCase[] = [
  chat('message', { message: TEXT }),
  chat('thread', { message: 'm', googlechat: { threadKey: `k ${APP}` } }),
  chat('cards', { message: 'm', googlechat: { cards } }),
  chat('new cards', { message: 'm', googlechat: { cardsV2 } }),
  chat('invalid cards', { message: 'm', googlechat: { cards: '- header: x' } }),
  chat('invalid new cards', { message: 'm', googlechat: { cardsV2: 'x' } }),
  chat('unknown recipient', { message: 'm' }, { recipient: 'other' }),
  chat(
    'error',
    { message: 'm' },
    { responses: [answer({ error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } }, 400)] },
  ),
  chat('no JSON', { message: 'm' }, { responses: [{ status: 500, body: 'x' }] }),
  chat('invalid address', { message: 'm' }, { settings: { webhooks: { space: ':x' } } }),
];

const ALERT = {
  labels: { severity: 'x', app: APP },
  annotations: { description: TEXT },
  generatorURL: 'https://example.com/x',
};
const alertmanager = (
  name: string,
  settings: unknown,
  template: unknown = { alertmanager: ALERT },
  more: Partial<ServiceCase> = {},
): ServiceCase => ({
  name: `alertmanager: ${name}`,
  service: 'alertmanager',
  settings,
  template,
  ...more,
});
const ALERTMANAGER: ServiceCase[] = [
  alertmanager('one target', { targets: ['am.example.com:9093'] }),
  alertmanager('basic authentication', {
    targets: ['am.example.com'],
    scheme: 'https',
    apiPath: '/x/alerts',
    basicAuth: { username: 'u', password: 'p' },
    bearerToken: 't',
    timeout: 5,
    ...connection,
  }),
  alertmanager('token', { targets: ['am.example.com'], bearerToken: 't' }),
  alertmanager('no labels', { targets: ['am.example.com'] }, { alertmanager: {} }),
  alertmanager(
    'address of the repository',
    { targets: ['am.example.com'] },
    { alertmanager: { labels: { a: 'b' }, annotations: {} } },
  ),
  alertmanager(
    'address of git over SSH',
    { targets: ['am.example.com'] },
    { alertmanager: { labels: { a: 'b' }, generatorURL: 'git@github.com:argoproj/x.git' } },
  ),
  alertmanager(
    'invalid address',
    { targets: ['am.example.com'] },
    { alertmanager: { labels: { a: 'b' }, generatorURL: 'http://[::1' } },
  ),
  alertmanager('nothing', { targets: ['am.example.com'] }, { message: 'm' }),
  alertmanager('failure', { targets: ['am.example.com'] }, undefined, {
    responses: [{ status: 400, body: 'x' }],
  }),
];

const REST: ServiceCase[] = [
  {
    name: 'grafana',
    service: 'grafana',
    settings: { apiUrl: 'https://grafana.example.com/api', apiKey: 'k', ...connection },
    template: { message: TEXT },
    recipient: 'a|b|c',
  },
  {
    name: 'grafana: path',
    service: 'grafana',
    settings: { apiUrl: 'http://grafana.example.com:3000/x/api/?a=b', apiKey: 'k' },
    template: {},
    recipient: '',
  },
  ...withFailures({
    name: 'grafana: failure',
    service: 'grafana',
    settings: { apiUrl: 'https://grafana.example.com', apiKey: 'k' },
  }),
  {
    name: 'mattermost',
    service: 'mattermost',
    settings: { apiURL: 'https://mm.example.com', token: 't', ...connection },
    template: { message: TEXT },
    recipient: 'channel-id',
  },
  {
    name: 'mattermost: attachments',
    service: 'mattermost',
    settings: { apiURL: 'https://mm.example.com/', token: 't' },
    template: {
      message: 'm',
      mattermost: { attachments: json([{ title: APP, b: 1, a: [null, 1e21, '<x>'] }]) },
    },
    recipient: 'x',
  },
  {
    name: 'mattermost: invalid attachments',
    service: 'mattermost',
    settings: { apiURL: 'https://mm.example.com', token: 't' },
    template: { mattermost: { attachments: '{}' } },
  },
  ...withFailures({
    name: 'mattermost: failure',
    service: 'mattermost',
    settings: { apiURL: 'https://mm.example.com', token: 't' },
  }),
  {
    name: 'webex: room',
    service: 'webex',
    settings: { token: 't', ...connection },
    template: { message: TEXT },
    recipient: 'room',
  },
  {
    name: 'webex: person',
    service: 'webex',
    settings: { token: 't', apiURL: 'https://webex.example.com/' },
    recipient: 'a@example.com',
  },
  { name: 'webex: nothing', service: 'webex', settings: { token: 't' }, template: {}, recipient: '' },
  ...withFailures({ name: 'webex: failure', service: 'webex', settings: { token: 't' }, recipient: 'room' }),
  {
    name: 'newrelic',
    service: 'newrelic',
    settings: { apiKey: 'k', apiURL: 'https://api.eu.newrelic.com' },
    template: { message: TEXT, newrelic: { revision: 'r', user: 'u', changelog: 'c <x>' } },
    recipient: '123',
  },
  {
    name: 'newrelic: description',
    service: 'newrelic',
    settings: { apiKey: 'k', ...connection },
    template: { message: 'm', newrelic: { description: `d ${APP}` } },
    recipient: '123',
  },
  {
    name: 'newrelic: no key',
    service: 'newrelic',
    settings: {},
    template: { newrelic: {} },
    recipient: '123',
  },
  { name: 'newrelic: nothing', service: 'newrelic', settings: { apiKey: 'k' }, recipient: '123' },
  {
    name: 'telegram: channel',
    service: 'telegram',
    settings: { token: 'T:x' },
    template: { message: TEXT },
    recipient: 'channel',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: group',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: '-1000',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: thread',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: '-1000|2',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: no message',
    service: 'telegram',
    settings: { token: 'T' },
    template: {},
    recipient: 'x',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: invalid group',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: '-x',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: invalid thread',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: '-5|x',
    responses: [answer({ ok: true, result: {} })],
  },
  {
    name: 'telegram: wrong token',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: 'x',
    responses: [answer({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)],
  },
  {
    name: 'telegram: error',
    service: 'telegram',
    settings: { token: 'T' },
    recipient: 'x',
    responses: [
      answer({ ok: true, result: {} }),
      answer({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400),
    ],
  },
  {
    name: 'pushover',
    service: 'pushover',
    settings: { token: 'a'.repeat(30) },
    template: { message: TEXT },
    recipient: 'u'.repeat(30),
    responses: [
      answer({ status: 1, request: 'r' }, 200, {
        'X-Limit-App-Limit': '1',
        'X-Limit-App-Remaining': '1',
        'X-Limit-App-Reset': '1',
      }),
    ],
  },
  {
    name: 'pushover: no message',
    service: 'pushover',
    settings: { token: 'a'.repeat(30) },
    template: {},
    recipient: 'u'.repeat(30),
  },
  {
    name: 'pushover: invalid user',
    service: 'pushover',
    settings: { token: 'a'.repeat(30) },
    recipient: 'u',
  },
  {
    name: 'pushover: error',
    service: 'pushover',
    settings: { token: 'a'.repeat(30) },
    recipient: 'u'.repeat(30),
    responses: [answer({ status: 0, errors: ['user is invalid', 'x'] }, 400)],
  },
  {
    name: 'pushover: failure',
    service: 'pushover',
    settings: { token: 'a'.repeat(30) },
    recipient: 'u'.repeat(30),
    responses: [{ status: 500 }],
  },
];

const rocketLogin = answer({ status: 'success', data: { authToken: 'token', userId: 'user' } });
const rocketchat = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `rocketchat: ${name}`,
  service: 'rocketchat',
  settings: { email: 'a@example.com', password: 'p&w', serverUrl: 'https://rocket.example.com/base' },
  template,
  recipient: '#channel',
  responses: [rocketLogin, answer({ success: true })],
  ...more,
});
const ROCKET_CHAT: ServiceCase[] = [
  rocketchat('message', { message: TEXT }),
  rocketchat('room', { message: 'm' }, { recipient: 'ROOM' }),
  rocketchat(
    'person',
    { message: 'm' },
    {
      recipient: '@user',
      settings: {
        email: 'e',
        password: 'p',
        alias: 'argo',
        icon: ':x:',
        avatar: 'https://example.com/a.png',
        serverUrl: 'http://rocket.example.com:3000',
      },
    },
  ),
  rocketchat(
    'invalid icon',
    { message: 'm' },
    { settings: { icon: 'x', avatar: 'y', serverUrl: 'https://rocket.example.com' } },
  ),
  rocketchat('attachments', {
    message: 'm',
    rocketchat: {
      attachments: json([
        {
          title: APP,
          title_link: 'l',
          color: '#fff',
          fields: [{ short: true, title: 't', value: '<v>' }],
          unknown: 1,
        },
      ]),
    },
  }),
  rocketchat('invalid attachments', { message: 'm', rocketchat: { attachments: '{' } }),
  rocketchat(
    'wrong password',
    { message: 'm' },
    { responses: [answer({ status: 'error', message: 'Unauthorized' }, 401)] },
  ),
  rocketchat(
    'error',
    { message: 'm' },
    { responses: [rocketLogin, answer({ success: false, error: 'no channel' }, 400)] },
  ),
  rocketchat('no JSON', { message: 'm' }, { responses: [rocketLogin, { status: 502, body: 'x' }] }),
];

/** Key of a GitHub App. */
export const privateKey = readFileSync(
  join(import.meta.dirname, '../fixtures/notifications/github-app.pem'),
  'utf8',
);
/** The answer to the request for a token of an installation. */
export const githubToken = answer({ token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z' }, 201);
const github = (
  name: string,
  template: unknown,
  responses: FakeResponse[],
  more: Partial<ServiceCase> = {},
): ServiceCase => ({
  name: `github: ${name}`,
  service: 'github',
  settings: { appID: 1, installationID: 2, privateKey },
  template: { message: `m ${'x'.repeat(150)} ${APP}`, github: template },
  responses: [githubToken, ...responses],
  ...more,
});
const status = {
  state: 'success',
  label: `continuous-delivery/${APP}`,
  targetURL: 'https://example.com/?a=b&c',
};
const pullRequests = answer([{ number: 7 }, { number: 8 }]);
const marked = '{"id": 5, "body": "x\\n<!-- argocd-notifications tag -->"}';
const checkRun = {
  name: `check ${APP}`,
  details_url: 'https://example.com',
  status: 'completed',
  conclusion: 'success',
  started_at: '2024-01-01T00:00:00Z',
  completed_at: '2024-01-01T00:01:00Z',
  output: { title: 't', summary: 's <x>', text: 'x' },
};
const GITHUB: ServiceCase[] = [
  github('status', { status }, [answer({}, 201)]),
  github('status in GitHub Enterprise', { status }, [answer({}, 201)], {
    settings: {
      appID: '1',
      installationID: '2',
      privateKey,
      enterpriseBaseURL: 'https://ghe.example.com',
      ...connection,
    },
  }),
  github('status in GitHub Enterprise with a path', { status }, [answer({}, 201)], {
    settings: {
      appID: '1',
      installationID: '2',
      privateKey,
      enterpriseBaseURL: 'https://ghe.example.com/api/v3/',
    },
  }),
  github('status that fails', { status }, [
    answer({ message: 'Not Found', documentation_url: 'https://docs.example.com' }, 404),
  ]),
  github('status with details of the error', { status }, [
    answer(
      {
        message: 'Validation Failed',
        errors: [{ resource: 'Status', code: 'custom', field: 'f', message: 'no' }],
      },
      422,
    ),
  ]),
  github('rate limit', { status }, [
    answer({ message: 'API rate limit exceeded' }, 403, {
      'X-RateLimit-Limit': '5000',
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': '4102444800',
    }),
  ]),
  github('accepted', { status }, [answer({}, 202)]),
  github('error without JSON', { status }, [{ status: 500, body: '<html>' }]),
  github('no ids', { status }, [], { settings: { privateKey } }),
  github('ids that are no numbers', { status }, [], {
    settings: { appID: 'x', installationID: 2, privateKey },
  }),
  github('no key', { status }, [], { settings: { appID: 1, installationID: 2 } }),
  github('broken key', { status }, [], { settings: { appID: 1, installationID: 2, privateKey: 'x' } }),
  github('token that fails', { status }, [], { responses: [answer({ message: 'Bad credentials' }, 401)] }),
  github('twice', { status }, [answer({}, 201)], { times: 1 }),
  github(
    'other repository',
    {
      repoURLPath: 'git@github.com:other/repo.name.git',
      revisionPath: '{{.app.status.sync.revision}}',
      status,
    },
    [answer({}, 201)],
  ),
  github('invalid repository', { repoURLPath: 'nonsense', status }, []),
  github(
    'deployment',
    {
      deployment: {
        state: 'success',
        environment: `e/${APP}`,
        environmentURL: 'https://example.com',
        logURL: 'https://example.com/log',
        requiredContexts: ['a'],
        autoMerge: false,
        transientEnvironment: true,
        reference: 'v1',
      },
    },
    [answer([]), answer({ id: 9 }, 201), answer({}, 201)],
  ),
  github('deployment with little', { deployment: { state: 'pending' } }, [
    answer([]),
    answer({ id: 9 }, 201),
    answer({}, 201),
  ]),
  github(
    'deployment without contexts',
    { deployment: { state: 'success', environment: 'e', requiredContexts: [] } },
    [answer([]), answer({ id: 9 }, 201), answer({}, 201)],
  ),
  github('deployment that fails', { deployment: { state: 'success' } }, [
    answer([]),
    answer({ message: 'Conflict' }, 409),
  ]),
  github('deployment that exists', { deployment: { state: 'success', environment: 'e', reference: 'v1' } }, [
    answer([{ id: 4 }, { id: 5 }]),
    answer({}, 201),
  ]),
  github('comments', { pullRequestComment: { content: TEXT } }, [pullRequests, answer({ id: 1 }, 201)]),
  github('comments without pull requests', { pullRequestComment: { content: 'c' } }, [answer([])]),
  github('comments with a tag', { pullRequestComment: { content: 'c', commentTag: 'tag' } }, [
    answer([{ number: 7 }]),
    answer([]),
    answer({ id: 1 }, 201),
  ]),
  github('comments that exist', { pullRequestComment: { content: 'c', commentTag: 'tag' } }, [
    answer([{ number: 7 }]),
    { status: 200, body: `[{"id": 4, "body": "x"}, ${marked}]` },
    answer({ id: 1 }),
  ]),
  github('check run', { checkRun }, [answer({ id: 1 }, 201)]),
  github('check run in progress', { checkRun: { name: 'n', status: 'in_progress' } }, [
    answer({ id: 1 }, 201),
  ]),
  github(
    'check run with a conclusion',
    { checkRun: { name: 'n', status: 'in_progress', conclusion: 'failure' } },
    [answer({ id: 1 }, 201)],
  ),
  github(
    'check run with an end',
    { checkRun: { name: 'n', status: 'in_progress', completed_at: '2024-01-01T00:01:00Z' } },
    [answer({ id: 1 }, 201)],
  ),
  github('check run that completed', { checkRun: { name: 'n', status: 'completed' } }, [
    answer({ id: 1 }, 201),
  ]),
  github('check run with an invalid time', { checkRun: { ...checkRun, started_at: 'x' } }, [
    answer({ id: 1 }, 201),
  ]),
  github('check run without output', { checkRun: { name: 'n', output: {} } }, [answer({ id: 1 }, 201)]),
  github(
    'event',
    { repositoryDispatch: { event_type: `e-${APP}`, client_payload: `{"b": "${APP}", "a": [1, "<x>"]}` } },
    [{ status: 204 }],
  ),
  github('event without a payload', { repositoryDispatch: { event_type: 'e' } }, [{ status: 204 }]),
  github('event with an invalid payload', { repositoryDispatch: { event_type: 'e', client_payload: '{' } }, [
    { status: 204 },
  ]),
  github(
    'everything',
    {
      status,
      deployment: { state: 'success', reference: 'v1' },
      checkRun,
      repositoryDispatch: { event_type: 'e' },
    },
    [answer({}, 201), answer([]), answer({ id: 3 }, 201), answer({}, 201), answer({}, 201), { status: 204 }],
  ),
  github('nothing', undefined, []),
];

const sqs = (name: string, template: unknown, more: Partial<ServiceCase> = {}): ServiceCase => ({
  name: `awssqs: ${name}`,
  service: 'awssqs',
  settings: {
    queue: 'queue',
    region: 'us-east-1',
    key: 'AKIDEXAMPLE',
    secret: 'secret',
    endpointUrl: 'http://sqs.example.com',
  },
  template,
  recipient: 'other-queue',
  responses: [answer({ QueueUrl: 'http://sqs.example.com/1/queue' }), answer({ MessageId: 'x' })],
  ...more,
});
const queueUrl = answer({ QueueUrl: 'http://sqs.example.com/1/queue' });
const SQS: ServiceCase[] = [
  sqs('message', { message: TEXT }),
  sqs('group', { message: 'm', awssqs: { messageGroupId: `g ${APP}` } }),
  sqs('attributes', { message: 'm', awssqs: { messageAttributes: { a: APP } } }),
  sqs('queue of the settings', { message: 'm' }, { recipient: '' }),
  sqs(
    'account',
    { message: 'm' },
    {
      settings: {
        queue: 'queue',
        region: 'us-east-1',
        account: '123',
        key: 'k',
        secret: 's',
        endpointUrl: 'http://sqs.example.com/',
      },
    },
  ),
  sqs(
    'unknown queue',
    { message: 'm' },
    { responses: [answer({ __type: 'com.amazonaws.sqs#QueueDoesNotExist', message: 'no queue' }, 400)] },
  ),
  sqs(
    'message that fails',
    { message: 'm' },
    { responses: [queueUrl, answer({ __type: 'x#InvalidMessageContents', message: 'no' }, 400)] },
  ),
  sqs(
    'failures of the server',
    { message: 'm' },
    { responses: [{ status: 503 }, queueUrl, answer({ MessageId: 'x' })] },
  ),
];

/** Every request of these cases is compared with that of the original. */
export const SERVICE_CASES: readonly ServiceCase[] = [
  ...SLACK,
  ...TEAMS,
  ...WORKFLOWS,
  ...WEBHOOK,
  ...OPSGENIE,
  ...PAGERDUTY,
  ...GOOGLE_CHAT,
  ...ALERTMANAGER,
  ...REST,
  ...ROCKET_CHAT,
  ...GITHUB,
];

/** Their requests differ in the headers of the AWS SDK. */
export const SQS_CASES: readonly ServiceCase[] = SQS;

/** Asks the original to send the notifications of a case. */
export const oracleCall = ({
  service,
  settings,
  template,
  recipient,
  times,
  responses,
}: ServiceCase): OracleCall => ({
  op: 'send',
  p: {
    world: forOracle(serviceWorld(service, settings, template)),
    templates: ['t'],
    service: serviceName(service),
    recipient: recipient ?? '',
    times: times ?? 0,
    responses: responses ?? [],
  },
});

/** A request without what depends on the time or on chance. */
export function normalizeRequest({ host, raw }: RecordedRequest): RecordedRequest {
  return {
    // The oracle names the address of the first request on a connection. The next line has that of each request.
    host: host.startsWith('plain:') ? 'plain' : host,
    raw: raw
      .replace(/Bearer (eyJ[\w-]+)\.([\w-]+)\.[\w-]+/, (_, header: string, payload: string) => {
        const [head, claims] = [header, payload].map((part) =>
          JSON.parse(Buffer.from(part, 'base64url').toString()),
        );
        return `Bearer ${JSON.stringify(head)} ${claims.iss} ${claims.exp - claims.iat}`;
      })
      .replace(/("startsAt":")[^"]*/, '$1')
      .replace(/"time":\d+000,/, '"time":NOW,')
      .replace(/("cardId":")[\w-]{36}"/g, '$1ID"')
      // The time and the identifiers have another length.
      .replace(/^(Content-Length: )\d+(?=.*"startsAt")/ms, '$1N')
      .replace(/(User-Agent: opsgenie-go-sdk-\S+) .*/, '$1')
      // The original sends a comment that it changes with all other fields, which GitHub ignores.
      .replace(/^(PATCH .*Content-Length: )90(\r.*){"id":5,/s, '$183$2{'),
  };
}
