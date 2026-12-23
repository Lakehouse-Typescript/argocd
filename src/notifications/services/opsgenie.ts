/** Alerts in Opsgenie. The recipient is the id of a team, and the name of its key in the settings. */
import { ArgoError } from '../../errors.ts';
import { compareStrings } from '../../json/index.ts';
import { decodeJson, flag, mapOf, struct, text } from '../../settings/go-decode.ts';
import { goFloat, goMap, goSlice, goString, goStruct, optional, orderedJson, RawJson } from '../go-types.ts';
import type { HttpResponse } from '../http.ts';
import type { Notification } from './notification.ts';
import { sendWithRetries } from './retry.ts';
import {
  connectionFields,
  httpClient,
  type ParseTemplate,
  type Render,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

// In the original, the tags of `type` and `username` have a typing error, so that both are always written.
const responder = goStruct('services.Responder', {
  type: goString,
  name: optional(goString),
  id: optional(goString),
  username: goString,
});

/** An alert. */
export const opsgenieNotification = goStruct('services.OpsgenieNotification', {
  description: goString,
  priority: optional(goString),
  alias: optional(goString),
  note: optional(goString),
  actions: optional(goSlice(goString)),
  tags: optional(goSlice(goString)),
  details: optional(goMap(goString)),
  entity: optional(goString),
  visibleTo: optional(goSlice(responder)),
  user: optional(goString),
});

/** Renders all texts of the alert. */
export function opsgenieTemplater(
  name: string,
  config: NonNullable<Notification['opsgenie']>,
  parse: ParseTemplate,
): Templater {
  const fields = ['description', 'priority', 'alias', 'note', 'entity', 'user'] as const;
  const render = templateFields(name, config, fields, parse);
  const parseAll = (kind: string, sources: readonly string[] = []): Render[] =>
    sources.map((source, index) => parse(`${name}_${kind}_${index}`, source));

  const details = [...(config.details ?? [])].map(
    ([key, source]) => [key, parse(`${name}_detail_${key}`, source)] as const,
  );
  const visibleTo = config.visibleTo?.map((item, index) =>
    (['id', 'type', 'name', 'username'] as const).map(
      (field) => [field, parse(`${name}_responder_${index}_${field}`, item[field])] as const,
    ),
  );
  const actions = parseAll('action', config.actions);
  const tags = parseAll('tag', config.tags);
  return (notification, vars) => {
    const all = (templates: Render[]): string[] => templates.map((template) => template(vars));
    notification.opsgenie = {
      ...notification.opsgenie,
      ...render(vars),
      ...(config.details
        ? { details: new Map(details.map(([key, template]) => [key, template(vars)])) }
        : {}),
      ...(visibleTo
        ? {
            visibleTo: visibleTo.map((item) =>
              Object.fromEntries(item.map(([field, template]) => [field, template(vars)])),
            ),
          }
        : {}),
      ...(config.actions ? { actions: all(actions) } : {}),
      ...(config.tags ? { tags: all(tags) } : {}),
    };
  };
}

const options = struct('services.OpsgenieOptions', {
  apiUrl: text,
  apiKeys: mapOf(text),
  ...connectionFields,
  insecureSkipVerify: flag,
});

const RETRIES = { max: 4, minWaitMs: 1000, maxWaitMs: 30_000 };

/** Creates an alert. */
export const opsgenie = serviceFactory(options, (settings, context) => {
  const host = settings.apiUrl || 'api.opsgenie.com';
  // Like in the original, only hosts with `api` in their name get a secure connection.
  const url = `${host.includes('api') ? 'https' : 'http'}://${host}/v2/alerts`;
  return {
    async send(notification, { recipient }, signal) {
      const key = settings.apiKeys?.get(recipient);
      if (key === undefined) {
        throw new ArgoError('CONFIG_INVALID', `no API key configured for recipient ${recipient}`);
      }
      if (key === '') throw new ArgoError('CONFIG_INVALID', 'API key cannot be blank.');
      if (notification.opsgenie && !notification.opsgenie.description) {
        throw new ArgoError('INVALID_ARGUMENT', 'opsgenie notification description is missing');
      }
      if (!notification.message) throw new ArgoError('INVALID_ARGUMENT', 'message can not be empty');
      const { response, error } = await sendWithRetries(
        httpClient(context, settings, url),
        {
          method: 'POST',
          url,
          headers: [
            ['Content-Type', 'application/json; charset=utf-8'],
            ['Accept', 'application/json'],
            ['Authorization', `GenieKey ${key}`],
            [
              'User-Agent',
              `opsgenie-go-sdk-2.0.0 (${process.platform}/${process.arch === 'x64' ? 'amd64' : process.arch})`,
            ],
          ],
          body: requestBody(notification, recipient),
        },
        RETRIES,
        signal,
      );
      if (!response) throw error ?? new ArgoError('UNAVAILABLE', 'no answer');
      if (response.status >= 400) throw requestError(response);
    },
  };
});

function requestBody({ message, opsgenie: alert = {} }: Notification, team: string): string {
  const { alias, description, visibleTo, actions, tags, details, entity, priority, user, note } = alert;
  const responders = [{ type: 'team', id: team }];
  return `${orderedJson({
    message,
    alias: alias || undefined,
    description: description || undefined,
    responders: new RawJson(goSlice(responder).write(responders)),
    visibleTo: visibleTo?.length ? new RawJson(goSlice(responder).write(visibleTo)) : undefined,
    actions: actions?.length ? actions : undefined,
    tags: tags?.length ? tags : undefined,
    details: details?.size ? new RawJson(goMap(goString).write(details)) : undefined,
    entity: entity || undefined,
    source: 'Argo CD',
    priority: priority || undefined,
    user: user || undefined,
    note: note || undefined,
  })}\n`;
}

const answer = struct('ApiError', { message: text, took: goFloat, requestId: text, errors: mapOf(text) });

function requestError(response: HttpResponse): ArgoError {
  const kind = response.headers['x-opsgenie-errortype'];
  let details: ReturnType<typeof answer.read> = {};
  try {
    details = decodeJson(response.body, answer) ?? {};
  } catch {
    // The status has to be enough.
  }
  const { message = '', took = 0, requestId = '', errors } = details;
  const list = [...(errors ?? [])]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([key, value]) => `${key}:${value}`);
  return new ArgoError(
    'UNAVAILABLE',
    [
      `Error occurred with Status code: ${response.status}, Message: ${message}, Took: ${took.toFixed(6)}`,
      `RequestId: ${requestId}`,
      ...(kind ? [`Error Header: ${kind}`] : []),
      ...(errors ? [`Error Detail: map[${list.join(' ')}]`] : []),
    ].join(', '),
  );
}
