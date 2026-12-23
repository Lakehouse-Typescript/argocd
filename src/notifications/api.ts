/** Sends notifications with the settings of one namespace. */
import type { Application } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import type { ArgocdService } from './argocd-service.ts';
import { type NotificationsConfig, parseConfig, type SettingsSource } from './config.ts';
import { createService } from './services/index.ts';
import type { Notification } from './services/notification.ts';
import type { Destination, NotificationService, ServiceContext } from './services/service.ts';
import { Templates } from './templates.ts';
import { type ConditionResult, Triggers } from './triggers.ts';
import { type VariableSource, Variables } from './variables.ts';

/** What {@link NotificationsApi} needs beside the settings. */
export interface NotificationsApiOptions extends ServiceContext {
  service: ArgocdService;
  /** Whether users may have settings in their namespaces. Templates cannot use the Secret then. */
  hasSelfService: boolean;
}

/** Evaluates triggers, renders templates and sends notifications. */
export class NotificationsApi {
  readonly config: NotificationsConfig;
  /** Services by name. Callers may add their own. */
  readonly services: Map<string, NotificationService>;
  readonly #triggers: Triggers;
  readonly #templates: Templates;
  readonly #variables: VariableSource;

  /** Throws CONFIG_INVALID, EXPRESSION_INVALID or TEMPLATE_FAILED when the settings are not valid. */
  constructor(configMap: SettingsSource, secret: SettingsSource, options: NotificationsApiOptions) {
    const { logger, service, now } = options;
    this.config = parseConfig(configMap, secret, logger);
    const { services, triggers, templates, context } = this.config;
    this.services = new Map(
      [...services].map(([name, { type, settings }]) => [name, createService(type, settings, options)]),
    );
    this.#triggers = new Triggers(triggers, logger);
    this.#templates = new Templates(templates, now);
    const secrets = options.hasSelfService ? undefined : secret.data;
    this.#variables = { service, context, secrets, logger, now };
  }

  /** Evaluates the conditions of a trigger. */
  async runTrigger(name: string, app: Application, signal: AbortSignal): Promise<ConditionResult[]> {
    return this.#triggers.run(name, await Variables.for(app, this.#variables, signal));
  }

  /** Renders templates for a destination. */
  async format(
    app: Application,
    templates: readonly string[],
    destination: Destination,
    signal: AbortSignal,
  ): Promise<Notification> {
    return this.#templates.format(templates, await Variables.for(app, this.#variables, signal), destination);
  }

  /** Renders templates and sends the result. */
  async send(
    app: Application,
    templates: readonly string[],
    destination: Destination,
    signal: AbortSignal,
  ): Promise<void> {
    const service = this.services.get(destination.service);
    if (!service) {
      throw new ArgoError('NOT_FOUND', `notification service '${destination.service}' is not supported`);
    }
    await service.send(await this.format(app, templates, destination, signal), destination, signal);
  }
}
