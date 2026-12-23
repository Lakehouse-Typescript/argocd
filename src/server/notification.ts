/** `notification.NotificationService`: what the settings for notifications offer to users. */
import { hasReason } from '../cluster/api-error.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { type NotificationsConfig, parseConfig, type SettingsSource } from '../notifications/config.ts';
import type { messages, NotificationService, ServerCall, ServerExtra } from '../rpc/index.ts';
import { configMapData, secretData } from '../settings/objects.ts';
import type { ServerContext } from './context.ts';
import { CONFIG_MAPS, SECRETS } from './resource-types.ts';

type Context = Pick<ServerContext, 'kube' | 'logger' | 'namespace'>;

/** Implements the service. The lists are for all users who have logged in. */
export class NotificationServer implements NotificationService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  async listTriggers(_: messages.TriggersListRequest, call: ServerCall): Promise<messages.TriggerList> {
    return namesOf((await this.#config(call))?.triggers);
  }

  async listServices(_: messages.ServicesListRequest, call: ServerCall): Promise<messages.ServiceList> {
    return namesOf((await this.#config(call))?.services);
  }

  async listTemplates(_: messages.TemplatesListRequest, call: ServerCall): Promise<messages.TemplateList> {
    return namesOf((await this.#config(call))?.templates);
  }

  /** The settings; `undefined` when notifications are not installed. */
  async #config({ signal }: ServerCall): Promise<NotificationsConfig | undefined> {
    const { kube, logger, namespace } = this.#context;
    const source = (object: KubernetesObject, data: ReadonlyMap<string, string>): SettingsSource => ({
      namespace: object.metadata?.namespace ?? namespace,
      data,
    });
    try {
      const [configMap, secret] = await Promise.all([
        kube.get(CONFIG_MAPS, 'argocd-notifications-cm', { namespace, signal }),
        kube.get(SECRETS, 'argocd-notifications-secret', { namespace, signal }),
      ]);
      return parseConfig(
        source(configMap, configMapData(configMap)),
        source(secret, secretData(secret)),
        logger,
      );
    } catch (error) {
      if (hasReason(error, 'NotFound')) return undefined;
      throw error;
    }
  }
}

const namesOf = (entries: ReadonlyMap<string, unknown> | undefined): { items?: { name: string }[] } =>
  entries === undefined ? {} : { items: [...entries.keys()].sort().map((name) => ({ name })) };
