/** Subscriptions in the annotations of applications and projects. */
import type { Logger } from '../log.ts';
import { decodeYamlPartially, list, struct, text } from '../settings/go-decode.ts';
import type { NotificationsConfig } from './config.ts';
import type { Destinations } from './destinations.ts';

const PREFIX = 'notifications.argoproj.io';

/** The annotation that remembers which notifications were sent. */
export const NOTIFIED_ANNOTATION = `notified.${PREFIX}`;

/** Who wants to be told, in the notation of the annotations. */
interface Subscription {
  /** Empty for the default triggers. */
  trigger: string;
  service: string;
  recipients: readonly string[];
}

const subscriptionList = list(
  struct('subscriptions.Subscription', {
    trigger: list(text),
    destinations: list(struct('subscriptions.Destination', { service: text, recipients: list(text) })),
  }),
);

/**
 * Adds the destinations of annotations such as `notifications.argoproj.io/subscribe.on-deployed.slack: my-channel`
 * or of the list in `notifications.argoproj.io/subscriptions`.
 */
export function addAnnotationDestinations(
  destinations: Destinations,
  annotations: Readonly<Record<string, string>>,
  { defaultTriggers, serviceDefaultTriggers }: NotificationsConfig,
  logger: Logger,
): void {
  for (const { trigger, service, recipients } of subscriptionsOf(annotations, logger)) {
    const triggers = trigger === '' ? (serviceDefaultTriggers.get(service) ?? defaultTriggers) : [trigger];
    for (const recipient of recipients) {
      for (const name of triggers) destinations.add(name, { service, recipient });
    }
  }
}

function* subscriptionsOf(
  annotations: Readonly<Record<string, string>>,
  logger: Logger,
): Generator<Subscription> {
  for (const key of Object.keys(annotations).sort()) {
    const value = annotations[key] ?? '';
    if (key.startsWith(`${PREFIX}/subscribe.`)) yield subscriptionOf(key, value);
    else if (key.startsWith(`${PREFIX}/subscriptions`)) yield* readList(value, logger);
  }
}

/** Reads one annotation. The trigger may be missing. */
function subscriptionOf(key: string, value: string): Subscription {
  const [first = '', second] = key.slice(`${PREFIX}/subscribe.`.length).split('.');
  // Without a value, the service gets one notification for its default recipient.
  const recipients =
    value === ''
      ? ['']
      : value
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean);
  return second === undefined
    ? { trigger: '', service: first, recipients }
    : { trigger: first, service: second, recipients };
}

function* readList(yaml: string, logger: Logger): Generator<Subscription> {
  if (yaml === '') logger.error('Subscription is not defined');
  const { value = [], error } = decodeYamlPartially(yaml, subscriptionList);
  if (error) logger.error(`Notification subscription unmarshal error: ${error.message}`);
  for (const { trigger: triggers = [], destinations = [] } of value) {
    if (triggers.length === 0 && destinations.length === 0) {
      logger.info('Notification triggers and destinations are not configured');
    } else if (destinations.length === 0) {
      logger.info('Notification destinations are not configured');
    } else if (triggers.length === 0) {
      logger.info('Notification triggers are not configured');
    }
    for (const trigger of triggers.length > 0 ? triggers : ['']) {
      for (const { service = '', recipients = [] } of destinations) {
        logger.info(
          `Notification trigger: ${trigger}, service: ${service}, recipient: [${recipients.join(' ')}]`,
        );
        yield { trigger, service, recipients };
      }
    }
  }
}
