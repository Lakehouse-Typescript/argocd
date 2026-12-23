/** Posts in Mattermost. The recipient is the id of a channel. */
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { stringifyJson } from '../../json/index.ts';
import { decodeJson, flag, struct, text } from '../../settings/go-decode.ts';
import { goSlice, goString, goStruct, jsonValue, optional } from '../go-types.ts';
import { bearer, JSON_CONTENT } from '../http.ts';
import {
  connectionFields,
  httpClient,
  isSuccess,
  type ParseTemplate,
  requestFailed,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

/** Attachments as JSON text. */
export const mattermostNotification = goStruct('services.MattermostNotification', {
  attachments: optional(goString),
});

/** Renders the attachments. */
export function mattermostTemplater(
  name: string,
  config: { attachments?: string },
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, ['attachments'], parse);
  return (notification, vars) => {
    notification.mattermost = render(vars);
  };
}

const options = struct('services.MattermostOptions', {
  apiURL: text,
  token: text,
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Creates a post with the message and the attachments. */
export const mattermost = serviceFactory(options, (settings, context) => {
  const { apiURL = '', token = '' } = settings;
  const url = `${apiURL}/api/v4/posts`;
  return {
    async send(notification, { recipient }, signal) {
      const body = stringifyJson({
        channel_id: recipient,
        message: notification.message ?? '',
        props: { attachments: readAttachments(notification.mattermost?.attachments) },
      });
      const request = { method: 'POST', url, headers: [JSON_CONTENT, bearer(token)], body };
      const response = await withContext(
        'failed to request',
        httpClient(context, settings, apiURL).send(request, signal),
      );
      if (!isSuccess(response)) throw requestFailed(url, response);
    },
  };
});

/**
 * Reads the attachments. The message does not quote them like the original, because templates can put secrets
 * into them.
 */
function readAttachments(json: string | undefined): unknown {
  if (!json) return [];
  try {
    return decodeJson(json, goSlice(jsonValue)) ?? null;
  } catch (error) {
    if (!(error instanceof ArgoError)) throw error;
    throw wrapError('failed to unmarshal attachments', error);
  }
}
