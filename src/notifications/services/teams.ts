/** Cards for the webhooks of Microsoft Teams. The recipient is the name of a webhook in the settings. */
import { ArgoError, errorMessage } from '../../errors.ts';
import { type JsonObject, stringifyJson } from '../../json/index.ts';
import { decodeJson, flag, mapOf, struct, text } from '../../settings/go-decode.ts';
import { goSlice, goString, goStruct, jsonMap, optional, orderedJson, RawJson } from '../go-types.ts';
import { JSON_CONTENT } from '../http.ts';
import type { Notification } from './notification.ts';
import {
  connectionFields,
  httpClient,
  nonEmpty,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

/** The fields of a card. Facts, sections and actions are JSON texts. */
export const cardFields = {
  template: optional(goString),
  title: optional(goString),
  summary: optional(goString),
  text: optional(goString),
  themeColor: optional(goString),
  facts: optional(goString),
  sections: optional(goString),
  potentialAction: optional(goString),
};

/** A card, or the whole body of the request as `template`. */
export const teamsNotification = goStruct('services.TeamsNotification', cardFields);

/** Text before the message of an error in a template. Some have no space before the colon in the original. */
export const describeField = (name: string, service: string, field: string): string =>
  `error in '${name}' ${service}.${field}${['themeColor', 'potentialAction', 'adaptiveCard'].includes(field) ? '' : ' '}`;

const FIELDS = Object.keys(cardFields) as (keyof typeof cardFields)[];

/** Renders the fields of the card. */
export function teamsTemplater(
  name: string,
  config: NonNullable<Notification['teams']>,
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, FIELDS, parse, (field) => describeField(name, 'teams', field));
  return (notification, vars) => {
    notification.teams = { ...notification.teams, ...nonEmpty(render(vars)) };
  };
}

/** Settings of both kinds of webhooks. */
export const teamsOptions = struct('services.TeamsOptions', {
  recipientUrls: mapOf(text),
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Reads a list of JSON objects from a template. */
export function readObjects(json: string | undefined, name: string): (JsonObject | null)[] {
  if (!json) return [];
  try {
    return decodeJson(json, goSlice(jsonMap)) ?? [];
  } catch (error) {
    throw invalidJson(name, error);
  }
}

/** The error for a part of a card, with the text of the original. */
export const invalidJson = (name: string, cause: unknown): ArgoError =>
  new ArgoError('CONFIG_INVALID', `${name} unmarshalling error ${errorMessage(cause)}`, { cause });

/** Posts a card of the type `MessageCard`. */
export const teams = serviceFactory(teamsOptions, (settings, context) => ({
  async send(notification, { recipient }, signal) {
    const url = settings.recipientUrls?.get(recipient);
    if (url === undefined) {
      throw new ArgoError('CONFIG_INVALID', `no teams webhook configured for recipient ${recipient}`);
    }
    const body = notification.teams?.template || messageCard(notification);
    const request = { method: 'POST', url, headers: [JSON_CONTENT], body };
    const response = await httpClient(context, settings, url).send(request, signal);
    if (response.body !== '1') {
      throw new ArgoError('UNAVAILABLE', `teams webhook post error: ${response.body}`);
    }
  },
}));

function messageCard({ message, teams: card = {} }: Notification): string {
  const sections = readObjects(card.sections, 'teams sections');
  if (card.facts) sections.push({ facts: readObjects(card.facts, 'teams facts') });
  const actions = readObjects(card.potentialAction, 'teams potential action');
  // Go writes the keys of these objects in alphabetical order.
  const list = (items: unknown[]): RawJson | undefined =>
    items.length > 0 ? new RawJson(stringifyJson(items)) : undefined;
  return orderedJson({
    '@type': 'MessageCard',
    context: 'https://schema.org/extensions',
    title: card.title ?? '',
    summary: card.summary ?? '',
    text: card.text || (message ?? ''),
    themeColor: card.themeColor || undefined,
    potentialAction: list(actions),
    sections: list(sections),
  });
}
