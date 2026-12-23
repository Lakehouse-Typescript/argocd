/** Messages in Slack. The recipient is a channel. */
import { sleep } from '../../async.ts';
import { ArgoError, wrapError } from '../../errors.ts';
import { decodeJson, flag, list, struct, text } from '../../settings/go-decode.ts';
import { type GoType, goBool, goString, goStruct, optional } from '../go-types.ts';
import { encodeForm, type HttpClient } from '../http.ts';
import type { Notification } from './notification.ts';
import { retryAfter } from './retry.ts';
import {
  connectionFields,
  httpClient,
  isEmoji,
  isWebAddress,
  type ParseTemplate,
  type ServiceContext,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';
import { normalizeAttachments, normalizeBlocks } from './slack-structs.ts';

/** What happens when there is a message with the same grouping key already. */
export type DeliveryPolicy = 'Post' | 'PostAndUpdate' | 'Update';

const deliveryPolicy: GoType<DeliveryPolicy> = {
  type: 'string',
  zero: 'Post',
  read(value, path, decoder) {
    if (typeof value !== 'string') throw decoder.mismatch(value, path, this.type);
    return value === 'PostAndUpdate' || value === 'Update' ? value : 'Post';
  },
  write: (value) => goString.write(value ?? 'Post'),
  isEmpty: () => false,
};

/** The fields of a message that only Slack has. Attachments and blocks are JSON texts. */
export const slackNotification = goStruct('services.SlackNotification', {
  username: optional(goString),
  icon: optional(goString),
  attachments: optional(goString),
  blocks: optional(goString),
  groupingKey: goString,
  notifyBroadcast: goBool,
  deliveryPolicy,
});

/** Renders the texts of the message. */
export function slackTemplater(
  name: string,
  config: NonNullable<Notification['slack']>,
  parse: ParseTemplate,
): Templater {
  const fields = ['username', 'icon', 'attachments', 'blocks', 'groupingKey'] as const;
  const render = templateFields(name, config, fields, parse);
  const { notifyBroadcast = false, deliveryPolicy: policy = 'Post' } = config;
  return (notification, vars) => {
    notification.slack = { ...render(vars), notifyBroadcast, deliveryPolicy: policy };
  };
}

const options = struct('services.SlackOptions', {
  username: text,
  icon: text,
  token: text,
  signingSecret: text,
  channels: list(text),
  apiURL: text,
  disableUnfurl: flag,
  ...connectionFields,
  insecureSkipVerify: flag,
});
type SlackOptions = NonNullable<ReturnType<typeof options.read>>;

type Form = Record<string, string>;

/** The oldest threads are forgotten when there are more. The original remembers all of them. */
const MAX_THREADS = 10_000;
/** The first message of each group by recipient and grouping key. Like in the original, all services share it. */
const threads = new Map<string, string>();
/** The ids of the channels, which updates need instead of the names. */
const channelIds = new Map<string, string>();
const MAX_ATTEMPTS = 10;

function remember(map: Map<string, string>, key: string, value: string): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_THREADS) map.delete(map.keys().next().value ?? '');
}

/** Posts messages, answers in the thread of an earlier message, or updates that message. */
export const slack = serviceFactory(options, (settings, context) => {
  const apiUrl = settings.apiURL || 'https://slack.com/api/';
  return {
    async send(notification, { recipient }, signal) {
      const client = httpClient(context, settings, apiUrl);
      const { groupingKey = '', notifyBroadcast, deliveryPolicy: policy = 'Post' } = notification.slack ?? {};
      const form = messageForm(notification, settings, context);
      const thread = JSON.stringify([recipient, groupingKey]);
      const first = groupingKey === '' ? undefined : threads.get(thread);
      if (first !== undefined) form['thread_ts'] = first;

      if (first === undefined || policy !== 'Update') {
        const broadcast = notifyBroadcast ? { reply_broadcast: 'true' } : {};
        const posted = await call(
          client,
          `${apiUrl}chat.postMessage`,
          { ...form, channel: recipient, ...broadcast },
          signal,
        );
        if (groupingKey !== '' && first === undefined && posted.ts !== '')
          remember(threads, thread, posted.ts);
        remember(channelIds, recipient, posted.channel);
      }
      if (first !== undefined && policy !== 'Post') {
        const channel = channelIds.get(recipient) ?? recipient;
        await call(client, `${apiUrl}chat.update`, { ...form, channel, ts: first, as_user: 'true' }, signal);
      }
    },
  };
});

function messageForm(notification: Notification, settings: SlackOptions, { logger }: ServiceContext): Form {
  const { message = '', slack: own } = notification;
  const form: Form = { token: settings.token ?? '', text: message };
  const username = own?.username || settings.username;
  if (username) form['username'] = username;
  const icon = own?.icon || settings.icon;
  if (icon) {
    if (isEmoji(icon)) form['icon_emoji'] = icon;
    else if (isWebAddress(icon)) form['icon_url'] = icon;
    else logger.warn(`Icon reference '${icon}' is not a valid emoji or url`);
  }
  if (own) {
    // The messages do not quote the texts like the original, because templates can put secrets into them.
    const attachments = attempt('failed to unmarshal attachments', () =>
      normalizeAttachments(own.attachments || '[]'),
    );
    if (attachments !== undefined) form['attachments'] = attachments;
    form['blocks'] = attempt('failed to unmarshal blocks', () => normalizeBlocks(own.blocks || '[]'));
  }
  if (settings.disableUnfurl) Object.assign(form, { unfurl_links: 'false', unfurl_media: 'false' });
  return form;
}

function attempt<T>(context: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw wrapError(context, error);
  }
}

const answer = struct('chatResponseFull', {
  ok: flag,
  error: text,
  channel: text,
  ts: text,
  message_ts: text,
});

/** Calls a method of the Web API, again when Slack asks to wait. Returns the channel and the id of the message. */
async function call(
  client: HttpClient,
  url: string,
  form: Form,
  signal: AbortSignal,
): Promise<{ channel: string; ts: string }> {
  for (let count = 1; ; count++) {
    const response = await client.send(
      {
        method: 'POST',
        url,
        headers: [['Content-Type', 'application/x-www-form-urlencoded']],
        body: encodeForm(Object.entries(form)),
      },
      signal,
    );
    const wait = response.status === 429 ? retryAfter(response) : undefined;
    if (wait !== undefined && count < MAX_ATTEMPTS) {
      await sleep(wait, signal);
      continue;
    }
    if (response.status !== 200) {
      throw new ArgoError('UNAVAILABLE', `slack server error: ${response.statusText}`);
    }
    const {
      ok,
      error = '',
      channel = '',
      ts = '',
      message_ts = '',
    } = decodeJson(response.body, answer) ?? {};
    if (!ok && error.trim() !== '') throw new ArgoError('UNAVAILABLE', error);
    return { channel, ts: ts || message_ts };
  }
}
