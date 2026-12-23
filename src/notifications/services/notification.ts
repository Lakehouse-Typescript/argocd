/** A notification: a message, and what single services need in addition. */
import type { Read } from '../../settings/go-decode.ts';
import { goPointer, goString, goStruct, optional } from '../go-types.ts';
import { alertmanagerNotification } from './alertmanager.ts';
import { awsSqsNotification } from './aws-sqs.ts';
import { emailNotification } from './email.ts';
import { gcpPubsubNotification } from './gcp-pubsub.ts';
import { type GitHubTarget, githubNotification } from './github.ts';
import { googleChatNotification } from './google-chat.ts';
import { mattermostNotification } from './mattermost.ts';
import { newrelicNotification } from './newrelic.ts';
import { opsgenieNotification } from './opsgenie.ts';
import { pagerdutyNotification, pagerdutyV2Notification } from './pagerduty.ts';
import { rocketChatNotification } from './rocket-chat.ts';
import { slackNotification } from './slack.ts';
import { teamsNotification } from './teams.ts';
import { teamsWorkflowsNotification } from './teams-workflows.ts';
import { webhookNotification } from './webhook.ts';

/** The parts of a notification in the settings. */
export const notificationFields = {
  message: optional(goString),
  awssqs: optional(goPointer(awsSqsNotification)),
  gcppubsub: optional(goPointer(gcpPubsubNotification)),
  email: optional(goPointer(emailNotification)),
  slack: optional(goPointer(slackNotification)),
  mattermost: optional(goPointer(mattermostNotification)),
  rocketchat: optional(goPointer(rocketChatNotification)),
  teams: optional(goPointer(teamsNotification)),
  'teams-workflows': optional(goPointer(teamsWorkflowsNotification)),
  webhook: optional(webhookNotification),
  opsgenie: optional(goPointer(opsgenieNotification)),
  github: optional(goPointer(githubNotification)),
  alertmanager: optional(goPointer(alertmanagerNotification)),
  googlechat: optional(goPointer(googleChatNotification)),
  pagerduty: optional(goPointer(pagerdutyNotification)),
  pagerdutyv2: optional(goPointer(pagerdutyV2Notification)),
  newrelic: optional(goPointer(newrelicNotification)),
};

/** How a notification is written in the settings, where its texts are templates, and shown by the commands. */
export const notificationType = goStruct('services.Notification', notificationFields);

type Written = Read<typeof notificationType>;

/** A message with the parts for services such as `slack` or `email`. */
export type Notification = { [K in keyof Written]?: NonNullable<Written[K]> } & {
  github?: Partial<GitHubTarget>;
};

/** The start of the first line: of the message, or of the JSON when there is none. */
export function previewNotification(notification: Notification): string {
  const [line = ''] = (notification.message || notificationType.write(notification)).split('\n');
  const bytes = Buffer.from(line);
  return bytes.length > 100 ? `${bytes.subarray(0, 99).toString('utf8')}...` : line;
}
