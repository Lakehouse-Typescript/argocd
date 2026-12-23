/** Messages in Telegram. The recipient is the name of a channel, or the id of a group with `|` and a thread. */
import { ArgoError } from '../../errors.ts';
import { numberError, parseInt64 } from '../../gotemplate/strconv.ts';
import { decodeJson, flag, struct, text } from '../../settings/go-decode.ts';
import { encodeForm } from '../http.ts';
import { httpClient, serviceFactory } from './service.ts';

const HOST = 'https://api.telegram.org';

const options = struct('services.TelegramOptions', { token: text });
const answer = struct('APIResponse', { ok: flag, description: text });

/** Checks the token and sends the message as Markdown. */
export const telegram = serviceFactory(options, ({ token = '' }, context) => ({
  async send({ message }, { recipient }, signal) {
    const client = httpClient(context, {}, HOST);
    const call = async (method: string, form: Record<string, string>): Promise<void> => {
      const response = await client.send(
        {
          method: 'POST',
          url: `${HOST}/bot${token}/${method}`,
          headers: [['Content-Type', 'application/x-www-form-urlencoded']],
          body: encodeForm(Object.entries(form)) || undefined,
        },
        signal,
      );
      const { ok, description } = decodeJson(response.body, answer) ?? {};
      if (!ok)
        throw new ArgoError('UNAVAILABLE', description || `telegram answered with ${response.statusText}`);
    };
    await call('getMe', {});
    await call('sendMessage', {
      ...chat(recipient),
      ...(message ? { text: message } : {}),
      parse_mode: 'Markdown',
      // These have no meaning, but the original sends them.
      business_connection_id: '',
      entities: 'null',
      link_preview_options: '{}',
      reply_parameters: '{"message_id":0}',
    });
  },
}));

function chat(recipient: string): Record<string, string> {
  if (!recipient.startsWith('-')) return { chat_id: `@${recipient}` };
  const [group = '', thread] = recipient.split('|');
  const threadId = thread === undefined ? '0' : toInteger(thread, 'Atoi');
  return {
    chat_id: toInteger(group, 'ParseInt'),
    ...(threadId === '0' ? {} : { message_thread_id: threadId }),
  };
}

function toInteger(value: string, goFunction: string): string {
  const parsed = parseInt64(value, 10);
  if (parsed.error) throw new ArgoError('INVALID_ARGUMENT', numberError(goFunction, value, parsed.error));
  return String(parsed.value);
}
