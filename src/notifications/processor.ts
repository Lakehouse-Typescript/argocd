/** Sends the notifications that an application needs, and remembers them in its annotations. */
import type { Application, AppProject } from '../api/types.ts';
import { errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Counter, MetricsRegistry } from '../metrics/registry.ts';
import { addAnnotationDestinations } from './annotations.ts';
import type { NotificationsApi } from './api.ts';
import type { NotificationsConfig } from './config.ts';
import { addGlobalDestinations, Destinations } from './destinations.ts';
import { addLegacyDestinations } from './legacy.ts';
import { TooManyStatusesError } from './services/github.ts';
import type { Destination } from './services/service.ts';
import { NotificationsState } from './state.ts';
import type { ConditionResult } from './triggers.ts';

/** Options of {@link Processor}. */
export interface ProcessorOptions {
  /** Namespace of the settings that count for all applications. */
  namespace: string;
  /** Finds the project of an application, whose annotations have subscriptions, too. */
  projectOf: (app: Application) => AppProject | undefined;
  metrics: MetricsRegistry;
  /** The current time in milliseconds. */
  now: () => number;
}

/** What is needed to work on one trigger. */
interface Task {
  api: NotificationsApi;
  app: Application;
  state: NotificationsState;
  trigger: string;
  destinations: readonly Destination[];
  logger: Logger;
  signal: AbortSignal;
}

/** Evaluates the triggers with a subscription and sends notifications for those that are new. */
export class Processor {
  readonly #options: ProcessorOptions;
  readonly #deliveries: Counter;
  readonly #evaluations: Counter;

  constructor(options: ProcessorOptions) {
    const { metrics } = options;
    this.#options = options;
    this.#deliveries = metrics.counter({
      name: 'argocd_notifications_deliveries_total',
      help: 'Number of delivered notifications.',
      labels: ['trigger', 'service', 'succeeded'],
    });
    this.#evaluations = metrics.counter({
      name: 'argocd_notifications_trigger_eval_total',
      help: 'Number of trigger evaluations.',
      labels: ['name', 'triggered'],
    });
  }

  /** Works on one application with the settings of one namespace. Returns the annotations it should have now. */
  async process(
    api: NotificationsApi,
    app: Application,
    logger: Logger,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, string>>> {
    const { annotations = {} } = app.metadata;
    const destinations = [...this.#destinationsOf(app, api.config, logger)];
    if (destinations.length === 0) return annotations;
    const state = new NotificationsState(annotations);
    for (const [trigger, wanted] of destinations) {
      await this.#runTrigger({ api, app, state, trigger, destinations: wanted, logger, signal });
    }
    return state.addTo(annotations);
  }

  #destinationsOf(app: Application, config: NotificationsConfig, logger: Logger): Destinations {
    const { labels = {}, annotations = {} } = app.metadata;
    const destinations = new Destinations();
    addGlobalDestinations(destinations, config.subscriptions, config.defaultTriggers, labels);
    addAnnotationDestinations(destinations, annotations, config, logger);
    const project = this.#options.projectOf(app);
    if (project) {
      const { annotations: projectAnnotations = {} } = project.metadata;
      addAnnotationDestinations(destinations, projectAnnotations, config, logger);
      addLegacyDestinations(destinations, projectAnnotations, config);
    }
    return destinations;
  }

  async #runTrigger(task: Task): Promise<void> {
    const { api, app, state, trigger, destinations, logger, signal } = task;
    const { namespace } = api.config;
    let results: ConditionResult[] = [];
    try {
      results = await api.runTrigger(trigger, app, signal);
    } catch (error) {
      logger.error(
        `Failed to evaluate condition of trigger ${trigger}: ${errorMessage(error)} using the configuration in namespace ${namespace}`,
      );
    }
    for (const { isTriggered, oncePer, templates } of results) {
      logger.info(
        `Trigger '${trigger}' ${isTriggered ? 'TRIGGERED' : 'FAILED'} | revision: ${oncePer.slice(0, 8)} | templates: [${templates.join(' ')}]`,
      );
    }
    const settingsNamespace = this.#stateNamespace(namespace);
    for (const result of results) {
      this.#evaluations.add([trigger, String(result.isTriggered)]);
      for (const destination of destinations) {
        if (result.isTriggered) await this.#notify(task, result, destination);
        else state.set(settingsNamespace, trigger, result, destination, false, this.#options.now());
      }
    }
  }

  async #notify(task: Task, result: ConditionResult, destination: Destination): Promise<void> {
    const { api, app, state, trigger, logger, signal } = task;
    const { namespace } = api.config;
    const { service, recipient } = destination;
    const condition = `condition '${trigger}.${result.key}'`;
    const target = `{${service} ${recipient}}`;
    const settings = `using the configuration in namespace ${namespace}`;
    const setSent = (isSent: boolean): boolean =>
      state.set(this.#stateNamespace(namespace), trigger, result, destination, isSent, this.#options.now());
    if (!setSent(true)) {
      logger.info(`Notification about ${condition} already sent to '${target}' ${settings}`);
      return;
    }
    logger.info(`Sending notification about ${condition} to '${target}' ${settings}`);
    try {
      await api.send(app, result.templates, destination, signal);
    } catch (error) {
      const { name, namespace: appNamespace = '' } = app.metadata;
      logger.error(
        `Failed to notify recipient ${target} defined in resource ${appNamespace}/${name}: ${errorMessage(error)} ${settings}`,
      );
      if (error instanceof TooManyStatusesError) {
        logger.warn(error.message);
        return;
      }
      setSent(false);
      this.#deliveries.add([trigger, service, 'false']);
      return;
    }
    logger.debug(`Notification ${recipient} was sent ${settings}`);
    this.#deliveries.add([trigger, service, 'true']);
  }

  /** The state only names the namespace of settings that belong to users. */
  #stateNamespace(namespace: string): string | undefined {
    return namespace === this.#options.namespace ? undefined : namespace;
  }
}
