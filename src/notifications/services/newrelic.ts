/** Deployment markers in New Relic. The recipient is the id of the application there. */
import { ArgoError } from '../../errors.ts';
import { flag, struct, text } from '../../settings/go-decode.ts';
import { goString, goStruct, optional } from '../go-types.ts';
import { JSON_CONTENT } from '../http.ts';
import {
  connectionFields,
  httpClient,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

/** A deployment. */
export const newrelicNotification = goStruct('services.NewrelicNotification', {
  revision: goString,
  changelog: optional(goString),
  description: optional(goString),
  user: optional(goString),
});

const COMMIT = '(call .repo.GetCommitMetadata .app.status.sync.revision)';

/** Renders the deployment. What the template does not have comes from the last commit. */
export function newrelicTemplater(
  name: string,
  config: { revision?: string; changelog?: string; description?: string; user?: string },
  parse: ParseTemplate,
): Templater {
  const templates = {
    revision: config.revision || '{{.app.status.operationState.syncResult.revision}}',
    description: config.description ?? '',
    changelog: config.changelog || `{{${COMMIT}.Message}}`,
    user: config.user || `{{${COMMIT}.Author}}`,
  };
  const render = templateFields(name, templates, ['revision', 'description', 'changelog', 'user'], parse);
  return (notification, vars) => {
    notification.newrelic = render(vars);
  };
}

const options = struct('services.NewrelicOptions', {
  apiKey: text,
  apiURL: text,
  ...connectionFields,
  insecureSkipVerify: flag,
});

/** Records a deployment. Like in the original, the status of the answer does not matter. */
export const newrelic = serviceFactory(options, (settings, context) => {
  const { apiKey } = settings;
  const apiUrl = (settings.apiURL || 'https://api.newrelic.com').replace(/\/$/, '');
  return {
    async send({ newrelic: deployment, message }, { recipient }, signal) {
      if (!apiKey) throw new ArgoError('CONFIG_INVALID', 'apiKey is missing');
      if (!deployment) throw new ArgoError('INVALID_ARGUMENT', 'config is missing');
      const description = deployment.description || message || '';
      const response = await httpClient(context, settings, apiUrl).send(
        {
          method: 'POST',
          url: `${apiUrl}/v2/applications/${recipient}/deployments.json`,
          headers: [JSON_CONTENT, ['X-Api-Key', apiKey]],
          body: `{"deployment":${newrelicNotification.write({ ...deployment, description })}}`,
        },
        signal,
      );
      if (response.status >= 400) {
        context.logger.warn(`New Relic answered with status ${response.status}`, { service: 'newrelic' });
      }
    },
  };
});
