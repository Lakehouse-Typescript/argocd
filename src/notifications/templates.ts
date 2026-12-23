/** Templates: they turn the variables of an application into a notification. */
import { ArgoError } from '../errors.ts';
import { defineFunction, notificationFunctions, parseTemplate } from '../gotemplate/index.ts';
import { notificationTemplater } from './services/index.ts';
import type { Notification } from './services/notification.ts';
import type { Destination, ParseTemplate, Templater } from './services/service.ts';
import type { Variables } from './variables.ts';

/** The parsed templates of one configuration. */
export class Templates {
  readonly #templates: ReadonlyMap<string, Templater>;
  /** The variables of the notification that is being rendered. */
  #variables: Variables | undefined;

  /** Throws TEMPLATE_FAILED when a template is not valid. */
  constructor(templates: ReadonlyMap<string, Notification>, now: () => number) {
    const getHostByName = defineFunction(
      'string -> string',
      (_, name) => this.#variables?.hostAddress(name) ?? '',
    );
    const functions = new Map([...notificationFunctions(), ['getHostByName', getHostByName]]);
    const parse: ParseTemplate = (name, source = '') => {
      const template = parseTemplate(name, source, { functions, now: () => new Date(now()) });
      return (vars) => template.execute(vars);
    };
    this.#templates = new Map(
      [...templates].map(([name, config]) => [name, notificationTemplater(name, config, parse, now)]),
    );
  }

  /** Renders templates into one notification. Where several have the same part, the last one wins. */
  async format(
    names: readonly string[],
    variables: Variables,
    destination: Destination,
  ): Promise<Notification> {
    const templates = names.map((name) => {
      const template = this.#templates.get(name);
      if (!template) throw new ArgoError('NOT_FOUND', `template '${name}' is not supported`);
      return template;
    });
    const vars = variables.forTemplate(destination);
    return variables.evaluate(() => {
      this.#variables = variables;
      const notification: Notification = {};
      for (const template of templates) template(notification, vars);
      return notification;
    });
  }
}
