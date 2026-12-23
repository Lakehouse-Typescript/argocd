/** Adaptive cards for the workflows of Microsoft Teams. The recipient is the name of a webhook in the settings. */
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { renderTemplate } from '../../gotemplate/index.ts';
import { hostname, parseUrl, type Url } from '../../gotemplate/url.ts';
import { isObject, type JsonObject } from '../../json/index.ts';
import { compactJson, goString, goStruct, optional, orderedJson, RawJson } from '../go-types.ts';
import { JSON_CONTENT } from '../http.ts';
import type { Notification } from './notification.ts';
import {
  httpClient,
  isSuccess,
  nonEmpty,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';
import { cardFields, describeField, invalidJson, readObjects, teamsOptions } from './teams.ts';

const fields = { ...cardFields, adaptiveCard: optional(goString) };

/** The fields of a card, or a whole adaptive card as JSON text. */
export const teamsWorkflowsNotification = goStruct('services.TeamsWorkflowsNotification', fields);

const FIELDS = Object.keys(fields) as (keyof typeof fields)[];

/** Renders the fields of the card. */
export function teamsWorkflowsTemplater(
  name: string,
  config: NonNullable<Notification['teams-workflows']>,
  parse: ParseTemplate,
): Templater {
  const describe = (field: string): string => describeField(name, 'teams-workflows', field);
  const render = templateFields(name, config, FIELDS, parse, describe);
  return (notification, vars) => {
    notification['teams-workflows'] = { ...notification['teams-workflows'], ...nonEmpty(render(vars)) };
  };
}

/** Posts an adaptive card. */
export const teamsWorkflows = serviceFactory(teamsOptions, (settings, context) => ({
  async send(notification, { recipient }, signal) {
    const url = settings.recipientUrls?.get(recipient);
    if (url === undefined) {
      throw new ArgoError(
        'CONFIG_INVALID',
        `no teams-workflows webhook configured for recipient ${recipient}`,
      );
    }
    const problem = urlProblem(url);
    if (problem !== undefined) {
      throw new ArgoError('CONFIG_INVALID', `invalid webhook URL for recipient ${recipient}: ${problem}`);
    }
    const request = { method: 'POST', url, headers: [JSON_CONTENT], body: requestBody(notification) };
    const response = await withContext(
      'failed to post message to teams-workflows webhook',
      httpClient(context, settings, url).send(request, signal),
    );
    if (!isSuccess(response)) {
      const reason = response.body || 'no error details provided';
      throw new ArgoError(
        'UNAVAILABLE',
        `teams workflows webhook post error (status ${response.status}): ${reason}`,
      );
    }
  },
}));

const WORKFLOW_URL =
  /api\.(?:powerautomate|powerplatform)\.com|flow\.microsoft\.com|webhook\.office\.com\/workflows|\/powerautomate\//i;

function urlProblem(webhook: string): string | undefined {
  if (webhook === '') return 'webhook URL cannot be empty';
  let url: Url;
  try {
    url = parseUrl(webhook);
  } catch {
    return 'invalid webhook URL format';
  }
  const host = hostname(url.host);
  const isLocal = host === 'localhost' || host.startsWith('127.');
  if (url.scheme !== 'https' && !isLocal) return 'webhook URL must use HTTPS scheme';
  if (url.scheme !== 'https' && url.scheme !== 'http') return 'webhook URL must use HTTP or HTTPS scheme';
  if (url.host === '') return 'webhook URL must have a valid host';
  if (WORKFLOW_URL.test(webhook)) return undefined;
  return 'webhook URL does not appear to be a valid Microsoft Teams Workflows URL (Power Automate). Expected patterns: api.powerautomate.com, api.powerplatform.com, flow.microsoft.com, or webhook.office.com/workflows';
}

function requestBody(notification: Notification): string {
  try {
    const custom = notification['teams-workflows']?.adaptiveCard;
    const content = custom ? customCard(custom) : adaptiveCard(notification);
    return orderedJson({
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content }],
    });
  } catch (error) {
    throw wrapError('failed to generate message payload for teams-workflows', error);
  }
}

function customCard(json: string): RawJson {
  try {
    return new RawJson(compactJson(json));
  } catch (error) {
    throw invalidJson('teams-workflows adaptiveCard', error);
  }
}

function adaptiveCard(notification: Notification): unknown {
  const card = notification['teams-workflows'] ?? {};
  const read = (field: 'sections' | 'facts' | 'potentialAction', title: string): (JsonObject | null)[] =>
    readObjects(card[field], `teams-workflows ${title}`);
  const sections = read('sections', 'sections');
  const facts = read('facts', 'facts');
  const actions = read('potentialAction', 'potential action');

  const text = card.text || notification.message;
  const factLists = [facts, ...sections.map((section) => section?.['facts'])].map(factSet);
  return {
    type: 'AdaptiveCard',
    version: '1.4',
    body: [
      card.title && {
        type: 'TextBlock',
        text: card.title,
        size: 'Large',
        weight: 'Bolder',
        color: card.themeColor || undefined,
        wrap: true,
      },
      text && { type: 'TextBlock', text, wrap: true },
      ...factLists,
    ].filter(Boolean),
    ...withActions(actions.flatMap(openUrlAction)),
  };
}

const withActions = (actions: unknown[]): { actions?: unknown[] } => (actions.length > 0 ? { actions } : {});

function factSet(facts: unknown): unknown {
  const entries = (Array.isArray(facts) ? facts : []).flatMap((fact) =>
    isObject(fact) && typeof fact['name'] === 'string'
      ? [{ title: fact['name'], value: factValue(fact) }]
      : [],
  );
  return entries.length > 0 ? { type: 'FactSet', facts: entries } : undefined;
}

function factValue(fact: JsonObject): string {
  if (!Object.hasOwn(fact, 'value')) return '';
  const value = fact['value'];
  return typeof value === 'string' ? value : renderTemplate('{{ printf "%v" .value }}', { value });
}

function openUrlAction(action: JsonObject | null): unknown[] {
  const target = Array.isArray(action?.['targets']) ? action['targets'][0] : undefined;
  const url = isObject(target) ? target['uri'] : undefined;
  if (action?.['@type'] !== 'OpenUri' || typeof url !== 'string' || url === '') return [];
  const { name } = action;
  return [{ type: 'Action.OpenUrl', title: typeof name === 'string' && name !== '' ? name : undefined, url }];
}
