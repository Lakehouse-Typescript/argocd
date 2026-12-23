/** What all notification services have in common. */
import { ArgoError, wrapError } from '../../errors.ts';
import { parseUrl } from '../../gotemplate/url.ts';
import type { Logger } from '../../log.ts';
import { decodeYaml, flag, integer, type Shape, text } from '../../settings/go-decode.ts';
import { HttpClient, type HttpResponse, type HttpSettings } from '../http.ts';
import type { Notification } from './notification.ts';

/** Where a notification goes: the name of a service in the settings, and a recipient in its own notation. */
export interface Destination {
  service: string;
  recipient: string;
}

/** A configured service. */
export interface NotificationService {
  /** Sends a notification. Rejects when the service did not take it. */
  send(notification: Notification, destination: Destination, signal: AbortSignal): Promise<void>;
}

/** What services need from their surroundings. */
export interface ServiceContext {
  logger: Logger;
  http: HttpSettings;
  /** The current time in milliseconds. */
  now: () => number;
}

/** Creates a service from its settings in YAML. Throws CONFIG_INVALID. */
export type ServiceFactory = (settings: string, context: ServiceContext) => NotificationService;

/** Reads the settings of a service type with `shape` before it creates the service. */
export const serviceFactory =
  <T extends object>(
    shape: Shape<T>,
    create: (options: T, context: ServiceContext) => NotificationService,
  ): ServiceFactory =>
  (settings, context) =>
    create(decodeYaml(settings, shape) ?? shape.zero, context);

const int: Shape<number> = { ...integer, type: 'int' };

/**
 * Settings for the connections of most services. Those of the connection pool are accepted, but every request has a
 * connection of its own: the original creates a new pool for every notification.
 */
export const connectionFields = {
  insecureSkipVerify: flag,
  maxIdleConns: int,
  maxIdleConnsPerHost: int,
  maxConnsPerHost: int,
  idleConnTimeout: text,
};

/** The HTTP client for the service at `serviceUrl`. */
export const httpClient = (
  context: ServiceContext,
  options: { insecureSkipVerify?: boolean },
  serviceUrl: string,
  timeoutMs?: number,
): HttpClient =>
  new HttpClient(context.http, {
    insecure: options.insecureSkipVerify,
    serviceUrl,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

/** True for the codes from 200 to 299. */
export const isSuccess = (response: HttpResponse): boolean =>
  response.status >= 200 && response.status <= 299;

/**
 * The error for an answer that is no success. It names only the origin of the URL, since the rest of it and the body
 * of the request, which the original prints, may contain secrets.
 */
export function requestFailed(url: string, response: HttpResponse): ArgoError {
  const target = URL.canParse(url) ? new URL(url).origin : 'the service';
  return new ArgoError(
    'UNAVAILABLE',
    `request to ${target} has failed with error code ${response.status} : ${response.body}`,
  );
}

/** True for an `http` or `https` URL with a host. */
export function isWebAddress(text: string): boolean {
  try {
    // A `#` is not allowed in the host.
    parseUrl(text.replaceAll('#', '%23'));
    const { scheme, host } = parseUrl(text);
    return (scheme === 'http' || scheme === 'https') && host !== '';
  } catch {
    return false;
  }
}

/** True for the name of an emoji, such as `:rocket:`. */
export const isEmoji = (text: string): boolean => /^:[^\n]+:$/.test(text);

/** Values that templates can use. */
export type TemplateVars = Record<string, unknown>;

/** A parsed template. */
export type Render = (vars: TemplateVars) => string;

/** Parses a template. A missing one renders nothing. Throws TEMPLATE_FAILED. */
export type ParseTemplate = (name: string, source: string | undefined) => Render;

/** Renders the part of a template that belongs to one service into a notification. */
export type Templater = (notification: Notification, vars: TemplateVars) => void;

/**
 * Parses the given fields as templates. The result renders them, in the same order. `describe` returns the text
 * before the message of an error in a field.
 */
export function templateFields<K extends string>(
  name: string,
  config: { readonly [P in K]?: string },
  fields: readonly K[],
  parse: ParseTemplate,
  describe?: (field: K) => string,
): (vars: TemplateVars) => Record<K, string> {
  const templates = fields.map((field) => {
    try {
      return [field, parse(name, config[field])] as const;
    } catch (error) {
      throw describe ? wrapError(describe(field), error) : error;
    }
  });
  return (vars) =>
    Object.fromEntries(templates.map(([field, render]) => [field, render(vars)])) as Record<K, string>;
}

/** The members that are not empty. */
export const nonEmpty = <K extends string>(texts: Record<K, string>): { [P in K]?: string } =>
  Object.fromEntries(Object.entries(texts).filter(([, text]) => text !== '')) as { [P in K]?: string };
