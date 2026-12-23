/** Alerts for Prometheus Alertmanager. */
import { ArgoError, errorMessage } from '../../errors.ts';
import { parseUrl, UrlError } from '../../gotemplate/url.ts';
import { flag, integer, list, struct, text } from '../../settings/go-decode.ts';
import { type GoType, goMap, goString, goStruct } from '../go-types.ts';
import { basicAuth, bearer, type Header, JSON_CONTENT } from '../http.ts';
import {
  connectionFields,
  httpClient,
  type ParseTemplate,
  requestFailed,
  serviceFactory,
  type Templater,
  type TemplateVars,
} from './service.ts';
import { basicAuthOptions } from './webhook.ts';

const NAME_LABEL = 'alertname';

/** `time.Time` as RFC 3339 text. */
const time: GoType<string> = {
  ...goString,
  type: 'time.Time',
  write: (value) => goString.write(value || '0001-01-01T00:00:00Z'),
};

/** An alert. */
export const alertmanagerNotification = goStruct('services.AlertmanagerNotification', {
  labels: goMap(goString),
  annotations: goMap(goString),
  generatorURL: goString,
  startsAt: time,
});

/** Renders the labels, the annotations and the address of the application's source. */
export function alertmanagerTemplater(
  name: string,
  config: { labels?: Map<string, string>; annotations?: Map<string, string>; generatorURL?: string },
  parse: ParseTemplate,
  now: () => number,
): Templater {
  // An empty result keeps the text of the template.
  const renderAll = (entries: Map<string, string>, vars: TemplateVars): Map<string, string> =>
    new Map([...entries].map(([key, source]) => [key, parse(name, source)(vars) || source]));
  return (notification, vars) => {
    const url = parse(name, config.generatorURL || '{{.app.spec.source.repoURL}}')(vars);
    const generatorURL = webAddress(url || (notification.alertmanager?.generatorURL ?? ''));
    checkUrl(generatorURL);
    if (!config.labels?.size) throw new ArgoError('CONFIG_INVALID', 'at least one label pair required');
    const labels = renderAll(config.labels, vars);
    if (!labels.has(NAME_LABEL)) labels.set(NAME_LABEL, name);
    notification.alertmanager = {
      ...notification.alertmanager,
      labels,
      ...(config.annotations?.size ? { annotations: renderAll(config.annotations, vars) } : {}),
      generatorURL,
      startsAt: new Date(now()).toISOString(),
    };
  };
}

/** `git@host:organization/repository` becomes an https address. */
const webAddress = (url: string): string =>
  url.startsWith('git@') ? `https://${url.slice(4).replace(':', '/')}` : url;

function checkUrl(url: string): void {
  try {
    parseUrl(url);
  } catch (error) {
    if (error instanceof UrlError) throw new ArgoError('INVALID_ARGUMENT', error.message, { cause: error });
    throw error;
  }
}

const options = struct('services.AlertmanagerOptions', {
  targets: list(text),
  scheme: text,
  apiPath: text,
  basicAuth: basicAuthOptions,
  bearerToken: text,
  timeout: { ...integer, type: 'int' },
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Sends the alert to all targets. One that takes it is enough. */
export const alertmanager = serviceFactory(options, (settings, context) => {
  const targets = settings.targets?.length ? settings.targets : ['127.0.0.1:9093'];
  const urls = targets.map(
    (target) => `${settings.scheme || 'http'}://${target}${settings.apiPath || '/api/v2/alerts'}`,
  );
  const headers: Header[] = [JSON_CONTENT];
  if (settings.basicAuth) {
    headers.push(basicAuth(settings.basicAuth.username ?? '', settings.basicAuth.password ?? ''));
  } else if (settings.bearerToken) headers.push(bearer(settings.bearerToken));
  const timeoutMs = (settings.timeout || 3) * 1000;

  const sendTo = async (url: string, body: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const client = httpClient(context, settings, url, timeoutMs);
      const response = await client.send({ method: 'POST', url, headers, body }, signal);
      if (response.status === 200) return true;
      throw requestFailed(url, response);
    } catch (error) {
      context.logger.error(`alertmanager sent target: ${errorMessage(error)}`, { service: 'alertmanager' });
      return false;
    }
  };
  return {
    async send({ alertmanager: alert }, _destination, signal) {
      if (!alert) throw new ArgoError('INVALID_ARGUMENT', 'notification alertmanager no config');
      if (!alert.labels?.size) {
        throw new ArgoError('INVALID_ARGUMENT', 'alertmanager at least one label pair required');
      }
      const body = `[${alertmanagerNotification.write(alert)}]`;
      const results = await Promise.all(urls.map((url) => sendTo(url, body, signal)));
      if (!results.includes(true)) {
        throw new ArgoError('UNAVAILABLE', 'no events were successfully received by alertmanager');
      }
    },
  };
});
