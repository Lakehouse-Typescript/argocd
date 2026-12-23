/** Shows and tries out triggers and templates, for the commands of `argocd admin notifications`. */
import { readFile, stat } from 'node:fs/promises';
import type { Application } from '../api/types.ts';
import { indentJson } from '../cli/output.ts';
import { alignColumns } from '../cli/table.ts';
import type { KubeClient } from '../cluster/client.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { compareStrings, getString, isObject, parseJson, stringifyJson } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';
import { base64, decodeValue, mapOf, struct, text } from '../settings/go-decode.ts';
import { configMapData, secretData } from '../settings/objects.ts';
import { parseYaml, splitYaml, stringifyYaml } from '../yaml/index.ts';
import { NotificationsApi } from './api.ts';
import type { ArgocdService } from './argocd-service.ts';
import { conditionType, type SettingsSource } from './config.ts';
import { parseDestination } from './destinations.ts';
import { type GoType, goMap, goSlice } from './go-types.ts';
import { type HttpSettings, httpSettings } from './http.ts';
import {
  APPLICATIONS,
  CONFIG_MAPS,
  DEFAULT_CONFIG_MAP_NAME,
  DEFAULT_SECRET_NAME,
  SECRETS,
} from './objects.ts';
import { notificationType, previewNotification } from './services/notification.ts';

/** Options of {@link NotificationTools}. */
export interface NotificationToolsOptions {
  /** Reads what does not come from files. A `KubeClient` fits; the caller closes it. */
  kube: Pick<KubeClient, 'get'>;
  /** Namespace of Argo CD. */
  namespace: string;
  /** File with the ConfigMap; `-` for standard input. By default it comes from the cluster. */
  configMapFile?: string | undefined;
  /** The same for the Secret; `:empty` for one without values. */
  secretFile?: string | undefined;
  service: ArgocdService;
  readStdin: () => Promise<string>;
  stdout: (text: string) => void;
  /** Gets the problems. Like in the original, they do not let a command fail. */
  stderr: (text: string) => void;
  /** Settings of the connections to the services, if they are not those of the environment. */
  http?: Partial<HttpSettings>;
  logger?: Logger;
}

const triggersType = goMap(goSlice(conditionType));
const templatesType = goMap(notificationType);

/** Runs the commands with the settings from files or from the cluster. */
export class NotificationTools {
  readonly #options: NotificationToolsOptions;

  constructor(options: NotificationToolsOptions) {
    this.#options = options;
  }

  /** `trigger get`: prints one trigger, or all. Throws INVALID_ARGUMENT for an unknown output. */
  async printTriggers(name: string | undefined, output: string, signal: AbortSignal): Promise<void> {
    const api = await this.#attempt('failed to get api', () => this.#api(signal));
    if (!api) return;
    const triggers = selected(api.config.triggers, name);
    const rows = [...triggers].flatMap(([trigger, conditions]) =>
      conditions.map(({ send = [], when = '' }, index) => [
        index === 0 ? trigger : '',
        send.join(', '),
        when,
      ]),
    );
    this.#print(triggers, triggersType, output, [['NAME', 'TEMPLATE', 'CONDITION'], ...rows]);
  }

  /** `template get`: prints one template, or all. Throws INVALID_ARGUMENT for an unknown output. */
  async printTemplates(name: string | undefined, output: string, signal: AbortSignal): Promise<void> {
    const api = await this.#attempt('failed to get api', () => this.#api(signal));
    if (!api) return;
    const templates = selected(api.config.templates, name);
    const rows = [...templates].map(([key, template]) => [key, previewNotification(template)]);
    this.#print(templates, templatesType, output, [['NAME', 'PREVIEW'], ...rows]);
  }

  /** `trigger run`: prints which conditions are true for an application, given by its name or by a file. */
  async runTrigger(name: string, resource: string, signal: AbortSignal): Promise<void> {
    const api = await this.#attempt('failed to get api', () => this.#api(signal));
    if (!api) return;
    const conditions = api.config.triggers.get(name);
    if (!conditions) {
      const names = [...api.config.triggers.keys()].sort(compareStrings).join(', ');
      this.#options.stderr(`trigger with name '${name}' does not exist (found ${names})\n`);
      return;
    }
    const app = await this.#attempt('failed to load resource', () => this.#application(resource, signal));
    if (!app) return;
    const results = await this.#attempt(`failed to execute trigger ${name}`, () =>
      api.runTrigger(name, app, signal),
    );
    if (!results) return;
    const rows = results.map(({ isTriggered }, index) => [
      conditions[index]?.when ?? '',
      String(isTriggered),
    ]);
    this.#printTable([['CONDITION', 'RESULT'], ...rows]);
  }

  /**
   * `template notify`: sends a notification with one template to recipients such as `slack:my-channel`. The recipient
   * `console:stdout` prints it. The logger should show debug messages, like that of the original.
   */
  async notify(
    template: string,
    resource: string,
    recipients: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    const api = await this.#attempt('failed to create API', () => this.#api(signal));
    if (!api) return;
    api.services.set('console', {
      send: async (notification) => this.#options.stdout(toYaml(notificationType.write(notification))),
    });
    const app = await this.#attempt('failed to load resource', () => this.#application(resource, signal));
    if (!app) return;
    for (const recipient of recipients) {
      const isSent = await this.#attempt(`failed to notify '${recipient}'`, async () => {
        await api.send(app, [template], parseDestination(recipient), signal);
        return true;
      });
      if (!isSent) return;
    }
  }

  /** Reports a failure and returns `undefined` then. */
  async #attempt<T>(context: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      this.#options.stderr(`${context}: ${errorMessage(error)}\n`);
      return undefined;
    }
  }

  async #api(signal: AbortSignal): Promise<NotificationsApi> {
    const { service, http, logger = silentLogger } = this.#options;
    const secret = await this.#secret(signal);
    const configMap = await this.#configMap(signal);
    try {
      return new NotificationsApi(configMap, secret, {
        service,
        http: httpSettings(http, logger),
        hasSelfService: false,
        now: Date.now,
        logger,
      });
    } catch (error) {
      throw new ArgoError('CONFIG_INVALID', `errors getting apis: [${errorMessage(error)}]`, {
        cause: error,
      });
    }
  }

  async #configMap(signal: AbortSignal): Promise<SettingsSource> {
    const { kube, namespace, configMapFile } = this.#options;
    if (!configMapFile) {
      const object = await kube.get(CONFIG_MAPS, DEFAULT_CONFIG_MAP_NAME, { namespace, signal });
      return { namespace, data: configMapData(object) };
    }
    const object = await this.#fromFile(configMapFile, 'ConfigMap', DEFAULT_CONFIG_MAP_NAME);
    const { data = new Map() } = decodeValue(object, configMapShape) ?? {};
    return { namespace, data };
  }

  async #secret(signal: AbortSignal): Promise<SettingsSource> {
    const { kube, namespace, secretFile } = this.#options;
    if (secretFile === ':empty') return { namespace, data: new Map() };
    if (!secretFile) {
      const object = await kube.get(SECRETS, DEFAULT_SECRET_NAME, { namespace, signal });
      return { namespace, data: secretData(object) };
    }
    const object = await this.#fromFile(secretFile, 'Secret', DEFAULT_SECRET_NAME);
    const { data = [], stringData = [] } = decodeValue(object, secretShape) ?? {};
    const decoded = [...data].map(([key, value]): [string, string] => [
      key,
      Buffer.from(value, 'base64').toString('utf8'),
    ]);
    return { namespace, data: new Map([...decoded, ...stringData]) };
  }

  /** Finds an object among the YAML documents of a file. */
  async #fromFile(file: string, kind: string, name: string): Promise<KubernetesObject> {
    const source = file === '-' ? await this.#options.readStdin() : await readFile(file, 'utf8');
    for (const json of splitYaml(source)) {
      const object = asObject(json, 'failed to unmarshal manifest: ');
      const isCore = !getString(object, 'apiVersion').includes('/');
      if (isCore && object['kind'] === kind && getString(object, 'metadata', 'name') === name) return object;
    }
    throw new ArgoError('NOT_FOUND', `file '${file}' does not have '/${kind}/${name}'`);
  }

  async #application(resource: string, signal: AbortSignal): Promise<Application> {
    const isFile = await stat(resource).then(
      (stats) => !stats.isDirectory(),
      () => false,
    );
    const { kube, namespace } = this.#options;
    const object = isFile
      ? asObject(stringifyJson(parseYaml(await readFile(resource, 'utf8'))))
      : await kube.get(APPLICATIONS, resource, { namespace, signal });
    return object as Partial<Application> as Application;
  }

  #print<T>(items: Map<string, T>, type: GoType<Map<string, T>>, output: string, rows: string[][]): void {
    const { stdout } = this.#options;
    if (output === '' || output === 'wide') this.#printTable(rows);
    else if (output === 'name') stdout([...items.keys()].map((name) => `${name}\n`).join(''));
    else if (output === 'json') stdout(`${indentJson(type.write(items))}\n`);
    else if (output === 'yaml') stdout(toYaml(type.write(items)));
    else throw new ArgoError('INVALID_ARGUMENT', `output '${output}' is not supported`);
  }

  #printTable(rows: readonly string[][]): void {
    const lines = rows.map((row) => `${row.join('\t')}\n`).join('');
    this.#options.stdout(alignColumns(lines, { minWidth: 5 }));
  }
}

const configMapShape = struct('v1.ConfigMap', { data: mapOf(text) });
const secretShape = struct('v1.Secret', { data: mapOf(base64), stringData: mapOf(text) });

const toYaml = (json: string): string => stringifyYaml(parseJson(json));

/** The item with this name, or all, in the order of their names. */
const selected = <T>(items: ReadonlyMap<string, T>, name = ''): Map<string, T> =>
  new Map([...items].filter(([key]) => name === '' || key === name).sort(([a], [b]) => compareStrings(a, b)));

/** Reads an object like `kubectl` does: it has to say of which kind it is. */
function asObject(json: string, context = ''): KubernetesObject {
  const object = parseJson(json);
  if (isObject(object) && getString(object, 'kind') !== '') return object;
  throw new ArgoError(
    'INVALID_ARGUMENT',
    `${context}error unmarshaling JSON: while decoding JSON: Object 'Kind' is missing in '${json}'`,
  );
}
