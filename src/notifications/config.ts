/** The settings of notifications: a ConfigMap with services, triggers and templates, and a Secret for its secrets. */
import { ArgoError, wrapError } from '../errors.ts';
import { compareStrings, isObject, type JsonObject, setOwn, stringifyJson } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { decodeYaml, list, mapOf, type Read, type Shape, text } from '../settings/go-decode.ts';
import { parseYaml } from '../yaml/index.ts';
import { type GlobalSubscription, globalSubscription } from './destinations.ts';
import { goSlice, goString, goStruct, optional } from './go-types.ts';
import { applyLegacyConfig } from './legacy.ts';
import { type Notification, notificationType } from './services/notification.ts';

/** The ConfigMap or the Secret with the settings, by default without content. */
export interface SettingsSource {
  namespace: string;
  /** For a Secret, the decoded values. */
  data: ReadonlyMap<string, string>;
}

/** How a condition of a trigger is written in the settings. */
export const conditionType = goStruct('triggers.Condition', {
  oncePer: optional(goString),
  when: optional(goString),
  description: optional(goString),
  send: optional(goSlice(goString)),
});

/** A condition and the templates that are sent when it is true. */
export type Condition = Read<typeof conditionType>;

/** Type and settings (YAML) of a service. */
export interface ServiceSettings {
  type: string;
  settings: string;
}

/** The parsed settings of one namespace. */
export interface NotificationsConfig {
  /** Where the settings come from. Empty when there is no ConfigMap. */
  namespace: string;
  /** Services by the name that destinations use. */
  services: Map<string, ServiceSettings>;
  triggers: Map<string, Condition[]>;
  templates: Map<string, Notification>;
  subscriptions: GlobalSubscription[];
  /** Used for subscriptions that name no trigger. */
  defaultTriggers: string[];
  /** Replace `defaultTriggers` for the subscriptions of a service. */
  serviceDefaultTriggers: Map<string, string[]>;
  /** The variable `context`. */
  context: Map<string, string>;
}

/**
 * Reads the settings, including those in the format of old versions. Throws CONFIG_INVALID. `$key` in a value of a
 * service stands for the value of the key in the Secret.
 */
export function parseConfig(
  configMap: SettingsSource,
  secret: SettingsSource,
  logger: Logger,
): NotificationsConfig {
  const { data, namespace } = configMap;
  const read = <T>(key: string, shape: Shape<T>): T | undefined => {
    const source = data.get(key);
    return source === undefined ? undefined : decodeYaml(source, shape);
  };
  const config: NotificationsConfig = {
    namespace,
    services: new Map(),
    triggers: new Map(),
    templates: new Map(),
    subscriptions: read('subscriptions', list(globalSubscription)) ?? [],
    defaultTriggers: read('defaultTriggers', list(text)) ?? [],
    serviceDefaultTriggers: new Map(),
    context: new Map(),
  };
  // The original reads the keys in a random order. Only the error message depends on it.
  for (const [key, value] of [...data].sort(([a], [b]) => compareStrings(a, b))) {
    readKey(config, key, value, secret, logger);
  }
  for (const [key, value] of read('context', mapOf(text)) ?? []) config.context.set(key, value);
  applyLegacyConfig(config, configMap, secret, logger);
  return config;
}

function readKey(
  config: NotificationsConfig,
  key: string,
  value: string,
  secret: SettingsSource,
  logger: Logger,
): void {
  const [kind, ...rest] = key.split('.');
  if (rest.length === 0) return;
  const name = rest.join('.');
  switch (kind) {
    case 'template': {
      const template = named(`failed to unmarshal template ${name}`, () =>
        decodeYaml(value, notificationType),
      );
      // `null` in place of a part is the same as no part, which the type of the result does not tell.
      config.templates.set(name, (template ?? {}) as Notification);
      break;
    }
    case 'service': {
      const [type = '', alias = type, ...others] = rest;
      if (others.length > 0) {
        throw new ArgoError(
          'CONFIG_INVALID',
          `invalid service key; expected 'service.<type>(.<name>)' but got '${key}'`,
        );
      }
      const settings = named(`failed to render service configuration ${type}`, () =>
        replaceSecrets(value, secret.data, logger),
      );
      config.services.set(alias, { type, settings });
      break;
    }
    case 'trigger':
      config.triggers.set(
        name,
        named(`failed to unmarshal trigger ${name}`, () => decodeYaml(value, list(conditionType))) ?? [],
      );
      break;
    case 'defaultTriggers':
      config.serviceDefaultTriggers.set(
        name,
        named(`failed to unmarshal default trigger ${name}`, () => decodeYaml(value, list(text))) ?? [],
      );
      break;
  }
}

function named<T>(context: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw wrapError(context, error);
  }
}

/** Puts the values of the Secret into all texts of a YAML document. The result is JSON, which is YAML, too. */
function replaceSecrets(yaml: string, secrets: ReadonlyMap<string, string>, logger: Logger): string {
  const replaceText = (value: string): string =>
    value.replace(/[$][\w-]+/g, (reference) => {
      const secret = secrets.get(reference.slice(1));
      // The original logs the whole value, which may hold other secrets.
      if (secret === undefined)
        logger.warn(`config referenced '${reference}', but key does not exist in secret`);
      return secret ?? reference;
    });
  const replaceAll = (value: unknown): unknown => {
    if (typeof value === 'string') return replaceText(value);
    if (Array.isArray(value)) return value.map(replaceAll);
    if (!isObject(value)) return value;
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) setOwn(result, replaceText(key), replaceAll(item));
    return result;
  };
  return stringifyJson(replaceAll(parseYaml(yaml)));
}
