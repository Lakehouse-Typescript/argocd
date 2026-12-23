/** Settings and subscriptions in the format of argocd-notifications before version 1.1. */

import { wrapError } from '../errors.ts';
import { stringifyJson } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { anything, decodeYaml, flag, list, mapOf, struct, text } from '../settings/go-decode.ts';
import type { Condition, NotificationsConfig, SettingsSource } from './config.ts';
import { type Destinations, globalSubscription, parseDestination } from './destinations.ts';
import { type Notification, notificationFields } from './services/notification.ts';

const servicesShape = struct('settings.legacyServicesConfig', {
  email: anything,
  slack: anything,
  opsgenie: anything,
  grafana: anything,
  webhook: list(anything),
});

const webhookName = struct('settings.legacyWebhookOptions', { name: text });

const configShape = struct('settings.legacyConfig', {
  triggers: list(
    struct('settings.legacyTrigger', {
      name: text,
      condition: text,
      description: text,
      template: text,
      enabled: flag,
    }),
  ),
  templates: list(
    struct('settings.legacyTemplate', { name: text, subject: text, body: text, ...notificationFields }),
  ),
  context: mapOf(text),
  subscriptions: list(globalSubscription),
});

/** Adds the settings in the keys `notifiers.yaml` of the Secret and `config.yaml` of the ConfigMap to `config`. */
export function applyLegacyConfig(
  config: NotificationsConfig,
  configMap: SettingsSource,
  secret: SettingsSource,
  logger: Logger,
): void {
  const services = secret.data.get('notifiers.yaml');
  if (services) {
    logger.warn("Key 'notifiers.yaml' in Secret is deprecated, please migrate to new settings");
    try {
      addServices(config, services);
    } catch (error) {
      throw wrapError('error unmarshaling legacy services config', error);
    }
  }
  const settings = configMap.data.get('config.yaml');
  if (settings) {
    logger.warn("Key 'config.yaml' in ConfigMap is deprecated, please migrate to new settings");
    try {
      addSettings(config, settings);
    } catch (error) {
      throw wrapError('error in unmarshaling legacy config', error);
    }
  }
}

function addServices(config: NotificationsConfig, yaml: string): void {
  const { webhook = [], ...others } = decodeYaml(yaml, servicesShape) ?? {};
  const services = Object.entries(others).map(([type, settings]) => ({ name: type, type, settings }));
  for (const settings of webhook) {
    const { name = '' } = decodeYaml(stringifyJson(settings), webhookName) ?? {};
    services.push({ name, type: 'webhook', settings });
  }
  for (const { name, type, settings } of services) {
    config.services.set(name, { type, settings: stringifyJson(settings) });
  }
}

function addSettings(config: NotificationsConfig, yaml: string): void {
  const { triggers = [], templates = [], context, subscriptions } = decodeYaml(yaml, configShape) ?? {};
  for (const [key, value] of context ?? []) config.context.set(key, value);
  if (subscriptions) config.subscriptions = subscriptions;

  for (const { name = '', subject, body, ...notification } of templates) {
    const template = notification as Notification;
    if (subject) template.email = { ...template.email, subject };
    if (body) template.message = body;
    config.templates.set(name, template);
  }

  for (const { name = '', condition, description, template, enabled } of triggers) {
    if (enabled) config.defaultTriggers.push(name);
    const [first = {}, ...others] = config.triggers.get(name) ?? [];
    const merged: Condition = { ...first };
    if (condition) merged.when = condition;
    if (template) merged.send = [template];
    if (description) merged.description = description;
    config.triggers.set(name, [merged, ...others]);
  }
}

const ANNOTATION = 'recipients.argocd-notifications.argoproj.io';

/**
 * Adds the recipients in old annotations such as `on-sync-failed.recipients.argocd-notifications.argoproj.io`. The
 * original looks for them only at projects.
 */
export function addLegacyDestinations(
  destinations: Destinations,
  annotations: Readonly<Record<string, string>>,
  { defaultTriggers, serviceDefaultTriggers }: NotificationsConfig,
): void {
  for (const key of Object.keys(annotations).sort()) {
    if (!key.endsWith(ANNOTATION)) continue;
    const trigger = key.slice(0, -ANNOTATION.length).replace(/\.+$/, '');
    const recipients = (annotations[key] ?? '').split(',').map((recipient) => recipient.trim());
    for (const recipient of recipients.filter(Boolean)) {
      const destination = parseDestination(recipient);
      const triggers =
        serviceDefaultTriggers.get(destination.service) ?? (trigger === '' ? defaultTriggers : [trigger]);
      for (const name of triggers) destinations.add(name, destination);
    }
  }
}
