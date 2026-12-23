/** Messages in Webex. The recipient is the mail address of a person or the id of a room. */
import { flag, struct, text } from '../../settings/go-decode.ts';
import { orderedJson } from '../go-types.ts';
import { bearer, JSON_CONTENT } from '../http.ts';
import { connectionFields, httpClient, requestFailed, serviceFactory } from './service.ts';

const options = struct('services.WebexOptions', {
  token: text,
  apiURL: text,
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Sends the message as Markdown. */
export const webex = serviceFactory(options, (settings, context) => {
  const url = `${(settings.apiURL || 'https://webexapis.com').replace(/\/$/, '')}/v1/messages`;
  return {
    async send({ message }, { recipient }, signal) {
      const isPerson = /^[^\t\n\f\r ]+@[^\t\n\f\r ]+\.[^\t\n\f\r ]+$/.test(recipient);
      const body = orderedJson({
        toPersonEmail: isPerson ? recipient : undefined,
        roomId: isPerson ? undefined : recipient || undefined,
        markdown: message || undefined,
      });
      const request = { method: 'POST', url, headers: [JSON_CONTENT, bearer(settings.token ?? '')], body };
      const response = await httpClient(context, settings, url).send(request, signal);
      if (response.status !== 200) throw requestFailed(url, response);
    },
  };
});
