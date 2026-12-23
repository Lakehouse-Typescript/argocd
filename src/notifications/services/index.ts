/** All notification services by the name of their type. */
import { ArgoError } from '../../errors.ts';
import { alertmanager, alertmanagerTemplater } from './alertmanager.ts';
import { awsSqs, awsSqsTemplater } from './aws-sqs.ts';
import { email, emailTemplater } from './email.ts';
import { gcpPubsub, gcpPubsubTemplater } from './gcp-pubsub.ts';
import { github, githubTemplater } from './github.ts';
import { googleChat, googleChatTemplater } from './google-chat.ts';
import { grafana } from './grafana.ts';
import { mattermost, mattermostTemplater } from './mattermost.ts';
import { nats } from './nats.ts';
import { newrelic, newrelicTemplater } from './newrelic.ts';
import type { Notification } from './notification.ts';
import { opsgenie, opsgenieTemplater } from './opsgenie.ts';
import { pagerduty, pagerdutyTemplater, pagerdutyV2, pagerdutyV2Templater } from './pagerduty.ts';
import { pushover } from './pushover.ts';
import { rocketChat, rocketChatTemplater } from './rocket-chat.ts';
import type {
  NotificationService,
  ParseTemplate,
  ServiceContext,
  ServiceFactory,
  Templater,
  TemplateVars,
} from './service.ts';
import { slack, slackTemplater } from './slack.ts';
import { teams, teamsTemplater } from './teams.ts';
import { teamsWorkflows, teamsWorkflowsTemplater } from './teams-workflows.ts';
import { telegram } from './telegram.ts';
import { webex } from './webex.ts';
import { webhook, webhookTemplater } from './webhook.ts';

const SERVICES: ReadonlyMap<string, ServiceFactory> = new Map([
  ['alertmanager', alertmanager],
  ['awssqs', awsSqs],
  ['email', email],
  ['gcppubsub', gcpPubsub],
  ['github', github],
  ['googlechat', googleChat],
  ['grafana', grafana],
  ['mattermost', mattermost],
  ['nats', nats],
  ['newrelic', newrelic],
  ['opsgenie', opsgenie],
  ['pagerduty', pagerduty],
  ['pagerdutyv2', pagerdutyV2],
  ['pushover', pushover],
  ['rocketchat', rocketChat],
  ['slack', slack],
  ['teams', teams],
  ['teams-workflows', teamsWorkflows],
  ['telegram', telegram],
  ['webex', webex],
  ['webhook', webhook],
]);

/** Creates a service of a type such as `slack` from its settings in YAML. Throws CONFIG_INVALID. */
export function createService(type: string, settings: string, context: ServiceContext): NotificationService {
  const factory = SERVICES.get(type);
  if (!factory) throw new ArgoError('CONFIG_INVALID', `service type '${type}' is not supported`);
  return factory(settings, context);
}

/**
 * Parses all texts of `config`. The result renders them into a notification that may have parts of other templates
 * already. Throws TEMPLATE_FAILED.
 */
export function notificationTemplater(
  name: string,
  config: Notification,
  parse: ParseTemplate,
  now: () => number,
): Templater {
  const message = parse(name, config.message);
  const templaters = serviceTemplaters(name, config, parse, now);
  return (notification: Notification, vars: TemplateVars) => {
    const text = message(vars);
    if (text !== '') notification.message = text;
    for (const render of templaters) render(notification, vars);
  };
}

/** The order is that of the original, as only the first error is reported. */
function serviceTemplaters(
  name: string,
  config: Notification,
  parse: ParseTemplate,
  now: () => number,
): Templater[] {
  const { awssqs, gcppubsub, slack, mattermost, rocketchat, email, webhook, opsgenie, github } = config;
  const { teams, 'teams-workflows': workflows, alertmanager, googlechat, pagerduty, pagerdutyv2 } = config;
  return [
    awssqs && awsSqsTemplater(name, awssqs, parse),
    gcppubsub && gcpPubsubTemplater(name, gcppubsub, parse),
    slack && slackTemplater(name, slack, parse),
    mattermost && mattermostTemplater(name, mattermost, parse),
    rocketchat && rocketChatTemplater(name, rocketchat, parse),
    email && emailTemplater(name, email, parse),
    webhook && webhookTemplater(name, webhook, parse),
    opsgenie && opsgenieTemplater(name, opsgenie, parse),
    github && githubTemplater(name, github, parse),
    teams && teamsTemplater(name, teams, parse),
    workflows && teamsWorkflowsTemplater(name, workflows, parse),
    alertmanager && alertmanagerTemplater(name, alertmanager, parse, now),
    googlechat && googleChatTemplater(name, googlechat, parse),
    pagerduty && pagerdutyTemplater(name, pagerduty, parse),
    pagerdutyv2 && pagerdutyV2Templater(name, pagerdutyv2, parse),
    config.newrelic && newrelicTemplater(name, config.newrelic, parse),
  ].filter((templater) => !!templater);
}
