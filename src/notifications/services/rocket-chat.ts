/** Messages in Rocket.Chat. The recipient is `#channel`, `@user` or the id of a room. */
import { ArgoError, wrapError } from '../../errors.ts';
import { hostname, parseUrl } from '../../gotemplate/url.ts';
import { decodeJson, flag, struct, text } from '../../settings/go-decode.ts';
import { goSlice, goString, goStruct, goTypeTable, optional, orderedJson, RawJson } from '../go-types.ts';
import { encodeForm, type Header, type HttpClient, JSON_CONTENT } from '../http.ts';
import {
  httpClient,
  isEmoji,
  isWebAddress,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

/** Attachments as JSON text. */
export const rocketChatNotification = goStruct('services.RocketChatNotification', {
  attachments: optional(goString),
});

/** Renders the attachments. */
export function rocketChatTemplater(
  name: string,
  config: { attachments?: string },
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, ['attachments'], parse);
  return (notification, vars) => {
    notification.rocketchat = render(vars);
  };
}

const attachments = goSlice(
  goTypeTable('models', {
    Attachment:
      'color?:string, text?:string, ts?:string, thumb_url?:string, message_link?:string, collapsed:bool, author_name?:string, author_link?:string, author_icon?:string, title?:string, title_link?:string, title_link_download?:string, image_url?:string, audio_url?:string, video_url?:string, actions?:[]AttachmentAction, button_alignment?:string, fields?:[]AttachmentField',
    AttachmentAction:
      'type?:string, text?:string, url?:string, image_url?:string, is_webview:bool, webview_height_ratio?:string, msg?:string, msg_in_chat_window:bool, msg_processing_type?:string',
    AttachmentField: 'short:bool, title?:string, value?:string',
  })('Attachment'),
);

const options = struct('services.RocketChatOptions', {
  alias: text,
  email: text,
  password: text,
  icon: text,
  avatar: text,
  serverUrl: text,
});

/** Logs in and posts the message. */
export const rocketChat = serviceFactory(options, (settings, context) => {
  const { alias, email = '', password = '', icon, avatar, serverUrl = '' } = settings;
  return {
    async send(notification, { recipient }, signal) {
      const api = apiUrl(serverUrl);
      const client = httpClient(context, {}, api);
      const login = await call(
        client,
        `${api}/login`,
        [['Content-Type', 'application/x-www-form-urlencoded']],
        encodeForm(Object.entries({ user: email, password })),
        signal,
      );
      const isChannel = /^[#@]/.test(recipient);
      if (icon && !isEmoji(icon)) context.logger.warn(`Icon reference '${icon}' is not a valid emoji`);
      if (avatar && !isWebAddress(avatar)) {
        context.logger.warn(`Avatar reference '${avatar}' is not a valid URL`);
      }
      const body = orderedJson({
        roomId: isChannel ? undefined : recipient || undefined,
        channel: isChannel ? recipient : undefined,
        text: notification.message || undefined,
        alias: alias || undefined,
        emoji: icon && isEmoji(icon) ? icon : undefined,
        avatar: avatar && isWebAddress(avatar) ? avatar : undefined,
        attachments: normalize(notification.rocketchat?.attachments),
      });
      const headers: Header[] = [
        JSON_CONTENT,
        ['X-Auth-Token', login.data?.authToken ?? ''],
        ['X-User-Id', login.data?.userID ?? ''],
      ];
      const result = await call(client, `${api}/chat.postMessage`, headers, body, signal);
      if (!result.success) throw new ArgoError('UNAVAILABLE', result.error || 'got false response');
    },
  };
});

function apiUrl(serverUrl: string): string {
  const url = parseUrl(serverUrl);
  const isSecure = url.scheme === 'https';
  const port = /:(\d+)$/.exec(url.host)?.[1] ?? (isSecure ? '443' : '80');
  const host = hostname(url.host);
  return `${isSecure ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}${url.path}/api/v1`;
}

function normalize(json: string | undefined): RawJson | undefined {
  if (!json) return undefined;
  try {
    const items = decodeJson(json, attachments);
    return items?.length ? new RawJson(attachments.write(items)) : undefined;
  } catch (error) {
    // The message does not quote the text like the original, because templates can put secrets into it.
    throw wrapError('failed to unmarshal attachments', error);
  }
}

const answer = struct('MessageResponse', {
  success: flag,
  error: text,
  status: text,
  message: { ...text, read: (value: unknown) => (typeof value === 'string' ? value : '') },
  data: struct('Data', { authToken: text, userID: text }),
});
type Answer = NonNullable<ReturnType<typeof answer.read>>;

async function call(
  client: HttpClient,
  url: string,
  headers: Header[],
  body: string,
  signal: AbortSignal,
): Promise<Answer> {
  const response = await client.send({ method: 'POST', url, headers, body }, signal);
  let result: Answer = {};
  try {
    result = decodeJson(response.body, answer) ?? {};
  } catch {
    if (response.status !== 200) throw new ArgoError('UNAVAILABLE', `Request error: ${response.statusText}`);
  }
  const { success, error, status = '', message } = result;
  if (success || (!error && status === 'success')) return result;
  throw new ArgoError(
    'UNAVAILABLE',
    error || (message ? `status: ${status}, message: ${message}` : 'got false response'),
  );
}
