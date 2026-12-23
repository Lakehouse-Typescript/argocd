/** Messages and cards in Google Chat. The recipient is the name of a webhook in the settings. */
import { randomUUID } from 'node:crypto';
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { formatUrl, parseUrl } from '../../gotemplate/url.ts';
import { stringifyJson } from '../../json/index.ts';
import { decodeJson, decodeYaml, flag, integer, mapOf, struct, text } from '../../settings/go-decode.ts';
import { goSlice, goString, goStruct, goTypeTable, optional } from '../go-types.ts';
import { encodeForm, JSON_CONTENT } from '../http.ts';
import { GOOGLE_CHAT_STRUCTS } from './google-chat-types.ts';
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

/** Cards of both versions as YAML, and the thread that they belong to. */
export const googleChatNotification = goStruct('services.GoogleChatNotification', {
  cards: goString,
  cardsV2: goString,
  threadKey: optional(goString),
});

/** Renders the cards and the key of the thread. */
export function googleChatTemplater(
  name: string,
  config: { cards?: string; cardsV2?: string; threadKey?: string },
  parse: ParseTemplate,
): Templater {
  const render = templateFields(
    name,
    config,
    ['cards', 'cardsV2', 'threadKey'],
    parse,
    (field) => `error in '${name}' googlechat.${field === 'threadKey' ? field : 'cards'} `,
  );
  return (notification, vars) => {
    notification.googlechat = { ...notification.googlechat, ...nonEmpty(render(vars)) };
  };
}

const typeOf = goTypeTable('chat', GOOGLE_CHAT_STRUCTS);
const cardTypes = goSlice(typeOf('Card'));
const cardV2Types = goSlice(typeOf('GoogleAppsCardV1Card'));

const options = struct('services.GoogleChatOptions', {
  webhooks: mapOf(text),
  ...connectionFields,
  insecureSkipVerify: flag,
});
const answer = struct('webhookReturn', {
  error: struct('webhookError', { code: { ...integer, type: 'int' }, message: text, status: text }),
});

/** Posts the cards, or the message when there are none. */
export const googleChat = serviceFactory(options, (settings, context) => ({
  async send(notification, { recipient }, signal) {
    const webhook = settings.webhooks?.get(recipient);
    if (webhook === undefined) {
      throw new ArgoError(
        'CONFIG_INVALID',
        `error creating client to webhook: no Google chat webhook configured for recipient ${recipient}`,
      );
    }
    let body: string;
    try {
      body = message(notification);
    } catch (error) {
      throw wrapError('cannot create message', error);
    }
    const url = threadUrl(webhook, notification.googlechat?.threadKey);
    const request = { method: 'POST', url, headers: [JSON_CONTENT], body };
    const client = httpClient(context, settings, webhook);
    const { error } = await withContext(
      'cannot send message',
      client.send(request, signal).then((response) => decodeJson(response.body, answer) ?? {}),
    );
    if (error) {
      const { code = 0, status = '', message = '' } = error;
      throw new ArgoError(
        'UNAVAILABLE',
        `error with message: code=${code} status=${status} message=${message}`,
      );
    }
  },
}));

function message({ message: text = '', googlechat }: Notification): string {
  const { cards, cardsV2 } = googlechat ?? {};
  if (!cards && !cardsV2) return `{"text":${stringifyJson(text)}}`;
  const newCards = (cardsV2 && decodeYaml(cardsV2, cardV2Types)) || [];
  const oldCards = (cards && decodeYaml(cards, cardTypes)) || [];
  const wrapped = newCards.map(
    (card) => `{"card":${typeOf('GoogleAppsCardV1Card').write(card)},"cardId":"${randomUUID()}"}`,
  );
  const parts = ['"text":""'];
  if (oldCards.length > 0) parts.push(`"cards":${cardTypes.write(oldCards)}`);
  if (wrapped.length > 0) parts.push(`"cardsV2":[${wrapped.join(',')}]`);
  return `{${parts.join(',')}}`;
}

/** Messages with the same key are answers in one thread. */
function threadUrl(webhook: string, threadKey: string | undefined): string {
  if (!threadKey) return webhook;
  const url = parseUrl(webhook);
  const query: [string, string][] = [
    ...new URLSearchParams(url.rawQuery),
    ['threadKey', threadKey],
    ['messageReplyOption', 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD'],
  ];
  return formatUrl({ ...url, rawQuery: encodeForm(query) });
}
