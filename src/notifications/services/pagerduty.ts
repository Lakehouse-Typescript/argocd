/** Incidents (`pagerduty`) and events (`pagerdutyv2`) in PagerDuty. */
import { ArgoError, errorMessage } from '../../errors.ts';
import { decodeJson, integer, list, mapOf, struct, text } from '../../settings/go-decode.ts';
import { goString, goStruct, optional, orderedJson } from '../go-types.ts';
import { type HttpResponse, JSON_CONTENT } from '../http.ts';
import {
  httpClient,
  isSuccess,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

const USER_AGENT = ['User-Agent', 'go-pagerduty/1.8.0'] as const;
const INCIDENTS = 'https://api.pagerduty.com/incidents';
const EVENTS = 'https://events.pagerduty.com/v2/enqueue';

/** An incident. */
export const pagerdutyNotification = goStruct('services.PagerDutyNotification', {
  title: goString,
  body: optional(goString),
  urgency: optional(goString),
  priorityId: optional(goString),
});

/** An event of the Events API v2. */
export const pagerdutyV2Notification = goStruct('services.PagerDutyV2Notification', {
  summary: goString,
  severity: goString,
  source: goString,
  component: optional(goString),
  group: optional(goString),
  class: optional(goString),
  url: goString,
  dedupKey: optional(goString),
});

/** Renders the incident. */
export function pagerdutyTemplater(
  name: string,
  config: { title?: string; body?: string; urgency?: string; priorityId?: string },
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, ['title', 'body', 'urgency', 'priorityId'], parse);
  return (notification, vars) => {
    notification.pagerduty = render(vars);
  };
}

const EVENT_FIELDS = [
  'summary',
  'severity',
  'source',
  'component',
  'group',
  'class',
  'url',
  'dedupKey',
] as const;

/** Renders the event. */
export function pagerdutyV2Templater(
  name: string,
  config: { [K in (typeof EVENT_FIELDS)[number]]?: string },
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, EVENT_FIELDS, parse);
  return (notification, vars) => {
    notification.pagerdutyv2 = render(vars);
  };
}

const incidentOptions = struct('services.PagerDutyOptions', { token: text, from: text, serviceId: text });

/** Creates an incident for the service whose id is the recipient. */
export const pagerduty = serviceFactory(incidentOptions, ({ token = '', from = '' }, context) => ({
  async send({ pagerduty: incident }, { recipient }, signal) {
    if (!incident) throw new ArgoError('INVALID_ARGUMENT', 'no config found for pagerduty');
    const body = orderedJson({
      incident: {
        type: 'incident',
        title: incident.title ?? '',
        service: { id: recipient || undefined, type: 'service_reference' },
        priority: { id: incident.priorityId || undefined, type: 'priority' },
        urgency: incident.urgency || undefined,
        // The type ends with a tab in the original, too.
        body: { type: 'incident_details\t', details: incident.body || undefined },
      },
    });
    const response = await httpClient(context, {}, INCIDENTS).send(
      {
        method: 'POST',
        url: INCIDENTS,
        headers: [
          JSON_CONTENT,
          USER_AGENT,
          ['Accept', 'application/vnd.pagerduty+json;version=2'],
          ['Authorization', `Token token=${token}`],
          ['From', from],
        ],
        body,
      },
      signal,
    );
    if (!isSuccess(response)) throw incidentError(response);
  },
}));

const eventOptions = struct('services.PagerDutyV2Options', { serviceKeys: mapOf(text) });

/** Triggers an event. The recipient is the name of a key in the settings. */
export const pagerdutyV2 = serviceFactory(eventOptions, ({ serviceKeys }, context) => ({
  async send({ pagerdutyv2: event }, { recipient }, signal) {
    const key = serviceKeys?.get(recipient);
    if (key === undefined) {
      throw new ArgoError('CONFIG_INVALID', `no API key configured for recipient ${recipient}`);
    }
    if (!event) throw new ArgoError('INVALID_ARGUMENT', 'no config found for pagerdutyv2');
    const body = orderedJson({
      routing_key: key,
      event_action: 'trigger',
      dedup_key: event.dedupKey || undefined,
      client: 'ArgoCD',
      client_url: event.url || undefined,
      payload: {
        summary: event.summary ?? '',
        source: event.source ?? '',
        severity: event.severity ?? '',
        component: event.component || undefined,
        group: event.group || undefined,
        class: event.class || undefined,
      },
    });
    const response = await httpClient(context, {}, EVENTS).send(
      { method: 'POST', url: EVENTS, headers: [JSON_CONTENT, USER_AGENT], body },
      signal,
    );
    if (response.status !== 202) throw eventError(response);
  },
}));

const errorObject = struct('EventsAPIV2ErrorObject', { status: text, message: text, errors: list(text) });
const incidentErrorObject = struct('APIError', {
  error: struct('APIErrorObject', { code: { ...integer, type: 'int' }, message: text, errors: list(text) }),
});

function eventError(response: HttpResponse): ArgoError {
  const prefix = `HTTP response with status code: ${response.status}`;
  let problem: string;
  try {
    const { status = '', message = '', errors = [] } = decodeJson(response.body, errorObject) ?? {};
    problem = `HTTP response failed with status code ${response.status}, status: ${status}, message: ${message}${details(errors)}`;
  } catch (error) {
    problem = `${prefix}, JSON unmarshal object body failed: ${errorMessage(error)}, body: ${response.body}`;
  }
  return new ArgoError('UNAVAILABLE', problem);
}

function incidentError(response: HttpResponse): ArgoError {
  const { status, headers, body } = response;
  let problem: string;
  if (!headers['content-type']?.toString().startsWith('application/json')) {
    problem = `HTTP response with status code ${status} does not contain Content-Type: application/json`;
  } else {
    try {
      const { error } = decodeJson(body, incidentErrorObject) ?? {};
      problem = error
        ? `HTTP response failed with status code ${status}, message: ${error.message ?? ''} (code: ${error.code ?? 0})${details(error.errors ?? [])}`
        : `HTTP response failed with status code ${status} and no JSON error object was present`;
    } catch (error) {
      problem = `HTTP response with status code ${status}, JSON error object decode failed: ${errorMessage(error)}`;
    }
  }
  return new ArgoError('UNAVAILABLE', problem);
}

/** The first detail, and how many there are more. */
function details(errors: readonly string[]): string {
  const [first, ...others] = errors;
  if (first === undefined) return '';
  if (others.length === 0) return `: ${first}`;
  return `: ${first} (and ${others.length} more error${others.length === 1 ? '' : 's'}...)`;
}
