/** Annotations in Grafana. The recipient holds the tags, separated by `|`. */
import { posix } from 'node:path';
import { formatUrl, parseUrl } from '../../gotemplate/url.ts';
import { flag, struct, text } from '../../settings/go-decode.ts';
import { orderedJson } from '../go-types.ts';
import { bearer, JSON_CONTENT } from '../http.ts';
import { connectionFields, httpClient, requestFailed, serviceFactory } from './service.ts';

const options = struct('services.GrafanaOptions', {
  apiUrl: text,
  apiKey: text,
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Adds an annotation with the message. */
export const grafana = serviceFactory(options, (settings, context) => {
  const { apiUrl = '', apiKey = '' } = settings;
  return {
    async send({ message = '' }, { recipient }, signal) {
      if (message === '') {
        context.logger.warn('Message is an empty string or not provided in the notifications template');
      }
      const url = parseUrl(apiUrl);
      const path = posix.join(url.path, 'annotations');
      const body = orderedJson({
        time: Math.floor(context.now() / 1000) * 1000,
        isRegion: false,
        tags: recipient.split('|'),
        text: message,
      });
      const request = {
        method: 'POST',
        url: formatUrl({ ...url, path }),
        headers: [JSON_CONTENT, bearer(apiKey)],
        body,
      };
      const response = await httpClient(context, settings, apiUrl).send(request, signal);
      if (response.status !== 200) throw requestFailed(apiUrl, response);
    },
  };
});
