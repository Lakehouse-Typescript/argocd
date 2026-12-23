/** Requests to any HTTP endpoint. */
import { ArgoError } from '../../errors.ts';
import { flag, integer, list, type Shape, struct, text } from '../../settings/go-decode.ts';
import { goMap, goString, goStruct } from '../go-types.ts';
import { basicAuth, canonicalName } from '../http.ts';
import { sendWithRetries } from './retry.ts';
import {
  connectionFields,
  httpClient,
  isSuccess,
  type ParseTemplate,
  requestFailed,
  serviceFactory,
  type Templater,
} from './service.ts';

/** Requests by the name of the webhook. */
export const webhookNotification = goMap(
  goStruct('services.WebhookNotification', { method: goString, body: goString, path: goString }),
);

/** Renders the body and the path of every request. */
export function webhookTemplater(
  name: string,
  config: Map<string, { method?: string; body?: string; path?: string }>,
  parse: ParseTemplate,
): Templater {
  const webhooks = [...config].map(([key, webhook]) => ({
    key,
    method: webhook.method ?? '',
    body: parse(name + key, webhook.body),
    path: parse(name + key, webhook.path),
  }));
  return (notification, vars) => {
    for (const { key, method, body, path } of webhooks) {
      notification.webhook ??= new Map();
      notification.webhook.set(key, { method, body: body(vars), path: path(vars) });
    }
  };
}

/** `time.Duration`: nanoseconds. */
const duration: Shape<number> = { ...integer, type: 'time.Duration' };

/** User name and password for HTTP basic authentication. */
export const basicAuthOptions = struct('BasicAuth', { username: text, password: text });

const options = struct('services.WebhookOptions', {
  url: text,
  headers: list(struct('Header', { name: text, value: text })),
  basicAuth: basicAuthOptions,
  retryWaitMin: duration,
  retryWaitMax: duration,
  retryMax: { ...integer, type: 'int' },
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Sends the message, or what the template says for the webhook with the name of the service. */
export const webhook = serviceFactory(options, (settings, context) => {
  const baseUrl = settings.url ?? '';
  const client = httpClient(context, settings, baseUrl);
  const retries = {
    max: settings.retryMax || 3,
    minWaitMs: (settings.retryWaitMin || 1e9) / 1e6,
    maxWaitMs: (settings.retryWaitMax || 5e9) / 1e6,
  };
  const headers = new Map(
    (settings.headers ?? []).map(({ name = '', value = '' }) => [canonicalName(name), value]),
  );
  if (settings.basicAuth) {
    headers.set(...basicAuth(settings.basicAuth.username ?? '', settings.basicAuth.password ?? ''));
  }
  return {
    async send(notification, destination, signal) {
      const override = notification.webhook?.get(destination.service);
      const url = override?.path ? joinPath(baseUrl, override.path) : baseUrl;
      const request = {
        method: override?.method || 'GET',
        url,
        headers: [...headers],
        body: override ? (override.body ?? '') : (notification.message ?? ''),
      };
      const { response, error, attempts, gaveUp } = await sendWithRetries(client, request, retries, signal);
      if (!response || gaveUp) {
        const target = URL.canParse(url) ? new URL(url).origin : 'invalid URL';
        const reason = error ? `: ${error.message}` : '';
        throw new ArgoError(
          'UNAVAILABLE',
          `${request.method} ${target} giving up after ${attempts} attempt(s)${reason}`,
          { cause: error },
        );
      }
      if (!isSuccess(response)) throw requestFailed(url, response);
    },
  };
});

const joinPath = (url: string, path: string): string =>
  `${url.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
