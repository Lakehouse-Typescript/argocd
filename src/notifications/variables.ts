/** The variables of conditions and templates: `app`, `context`, `repo`, `time` and so on. */
import { lookup } from 'node:dns/promises';
import type { Application, AppProject, HelmParameter } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { DURATIONS, GoLocation, GoTime, LAYOUTS } from '../expr/index.ts';
import { GoMap as ExprMap } from '../expr/values.ts';
import {
  defineFunction,
  GoInt,
  GoMap,
  GoNil,
  GoSlice,
  GoStruct,
  goTime,
  notificationHelpers,
  stringMap,
  stringSlice,
} from '../gotemplate/index.ts';
import { GoError } from '../gotemplate/values.ts';
import { isObject, type JsonObject, setOwn } from '../json/index.ts';
import type { Logger } from '../log.ts';
import type { AppDetails, ArgocdService, CommitMetadata } from './argocd-service.ts';
import type { Destination, TemplateVars } from './services/service.ts';
import {
  queryEscape,
  replaceAll,
  repositoryName,
  repositoryToHttps,
  toLower,
  toUpper,
} from './text-functions.ts';

/** Where the variables come from. */
export interface VariableSource {
  service: ArgocdService;
  /** The settings under the key `context`. */
  context: ReadonlyMap<string, string>;
  /** The values of the Secret; missing where users have settings of their own. */
  secrets?: ReadonlyMap<string, string> | undefined;
  logger: Logger;
  /** The current time in milliseconds. */
  now: () => number;
}

/** The variables for one application. */
export class Variables {
  readonly #app: Application;
  readonly #project: AppProject | undefined;
  readonly #source: VariableSource;
  readonly #commits: Lookup<CommitMetadata>;
  readonly #details: Lookup<AppDetails>;
  readonly #hosts = new Lookup((name) => lookup(name));

  private constructor(
    app: Application,
    project: AppProject | undefined,
    source: VariableSource,
    signal: AbortSignal,
  ) {
    this.#app = app;
    this.#project = project;
    this.#source = source;
    const { service } = source;
    this.#commits = new Lookup((revision) => {
      const { repoUrl, project: name } = commitSource(app);
      return service.getCommitMetadata(repoUrl, revision, name, signal);
    });
    this.#details = new Lookup(() => service.getAppDetails(app, signal));
  }

  /** The IP address of a host, for templates that are run by {@link evaluate}. */
  hostAddress(name: string): string {
    return this.#hosts.get(name).address;
  }

  /** Finds the project of the application. Without one, `appProject` is empty. */
  static async for(app: Application, source: VariableSource, signal: AbortSignal): Promise<Variables> {
    const { name = '', namespace = '' } = app.metadata;
    const project = app.spec?.project || 'default';
    try {
      return new Variables(app, await source.service.getAppProject(project, signal), source, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      source.logger.warn(`Failed to get AppProject for notification template: ${errorMessage(error)}`, {
        app: name,
        namespace,
        project,
      });
      return new Variables(app, undefined, source, signal);
    }
  }

  /**
   * Runs a condition or a template. Their functions cannot wait for an answer of the repo server. So the first call
   * of such a function only notes the question and fails; then this method waits for the answer and starts again.
   */
  async evaluate<T>(run: () => T): Promise<T> {
    while (true) {
      try {
        return run();
      } catch (error) {
        const lookups = [this.#commits, this.#details, this.#hosts];
        const isAnswered = await Promise.all(lookups.map((lookup) => lookup.answer()));
        if (!isAnswered.includes(true)) throw error;
      }
    }
  }

  /** The variables for conditions. */
  forCondition(): Record<string, unknown> {
    const { secrets, now } = this.#source;
    return {
      app: this.#app,
      appProject: this.#project ?? {},
      context: this.#contextForCondition(),
      ...(secrets
        ? { secrets: Object.fromEntries([...secrets].map(([key, value]) => [key, Buffer.from(value)])) }
        : {}),
      time: {
        ...DURATIONS,
        ...LAYOUTS,
        Now: () => GoTime.fromDate(new Date(now()), GoLocation.Local),
        Parse: withTexts((text) => GoTime.parse(LAYOUTS.RFC3339, text)),
      },
      strings: {
        ReplaceAll: withTexts(replaceAll, 3),
        ToUpper: withTexts(toUpper),
        ToLower: withTexts(toLower),
      },
      repo: {
        RepoURLToHTTPS: withTexts(repositoryToHttps),
        FullNameByRepoURL: withTexts(repositoryName),
        QueryEscape: withTexts(queryEscape),
        GetCommitMetadata: withTexts((revision) => commitForCondition(this.#commits.get(revision))),
        GetAppDetails: () => detailsForCondition(this.#details.get('')),
      },
    };
  }

  /** The variables for the templates of a notification. */
  forTemplate({ service, recipient }: Destination): TemplateVars {
    const { context, secrets } = this.#source;
    const helpers = notificationHelpers(
      new Map([
        [
          'GetCommitMetadata',
          defineFunction('string -> any', (_, revision) => commitForTemplate(this.#commits.get(revision))),
        ],
        ['GetAppDetails', defineFunction(' -> any', () => detailsForTemplate(this.#details.get('')))],
      ]),
    );
    return {
      app: withIntegers(this.#app),
      appProject: this.#project ? withIntegers(this.#project) : {},
      context: stringMap([['notificationType', service], ...context]),
      ...(secrets ? { secrets: secretsForTemplate(secrets) } : {}),
      ...helpers,
      serviceType: service,
      recipient,
    };
  }

  #contextForCondition(): ExprMap {
    const result = new ExprMap('map[string]string');
    for (const [key, value] of [['notificationType', ''] as const, ...this.#source.context])
      result.set(key, value);
    return result;
  }
}

/** Longest list of different questions that one condition or template may ask. */
const MAX_LOOKUPS = 100;

/** Answers that are fetched when an evaluation asks for them. */
class Lookup<T> {
  readonly #answers = new Map<string, { value: T } | { error: unknown }>();
  readonly #fetch: (question: string) => Promise<T>;
  #open: string | undefined;

  constructor(fetch: (question: string) => Promise<T>) {
    this.#fetch = fetch;
  }

  /** The answer. Throws when it is not known yet, or when it could not be fetched. */
  get(question: string): T {
    const answer = this.#answers.get(question);
    if (answer === undefined) {
      this.#open = question;
      throw new ArgoError('INTERNAL', 'the answer is not known yet');
    }
    // The engines add the position in the condition or in the template to errors of this class only.
    if ('error' in answer) throw new GoError(errorMessage(answer.error));
    return answer.value;
  }

  /** Fetches the answer that was missing. Returns false when there was none. */
  async answer(): Promise<boolean> {
    const question = this.#open;
    if (question === undefined) return false;
    this.#open = undefined;
    if (this.#answers.size >= MAX_LOOKUPS) return false;
    try {
      this.#answers.set(question, { value: await this.#fetch(question) });
    } catch (error) {
      this.#answers.set(question, { error });
    }
    return true;
  }
}

function commitSource(app: Application): { repoUrl: string; project: string } {
  const repoUrl = app.spec?.source?.repoURL;
  if (repoUrl === undefined) {
    throw new ArgoError('INVALID_ARGUMENT', 'failed to get application source repo URL');
  }
  const project = app.spec.project;
  if (project === undefined) throw new ArgoError('INVALID_ARGUMENT', 'failed to get application project');
  return { repoUrl, project };
}

/** A function for conditions that takes only texts. */
const withTexts =
  <T>(run: (...texts: string[]) => T, count = 1) =>
  (...args: unknown[]): T => {
    if (args.length !== count) {
      throw new ArgoError(
        'EXPRESSION_INVALID',
        `the function needs ${count} arguments, but has ${args.length}`,
      );
    }
    return run(
      ...args.map((arg) => {
        if (typeof arg === 'string') return arg;
        throw new ArgoError(
          'EXPRESSION_INVALID',
          `the function needs a text, but has a value of type ${typeof arg}`,
        );
      }),
    );
  };

const copies = new WeakMap<object, JsonObject>();

/** A copy whose whole numbers are integers in templates, like those in objects of the API server. */
function withIntegers(object: object): JsonObject {
  const convert = (value: unknown): unknown => {
    if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : value;
    if (Array.isArray(value)) return value.map(convert);
    return isObject(value) ? convertObject(value) : value;
  };
  const convertObject = (value: JsonObject): JsonObject => {
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) setOwn(result, key, convert(item));
    return result;
  };
  const copy = copies.get(object) ?? convertObject({ ...object });
  copies.set(object, copy);
  return copy;
}

/** A Secret holds bytes, so that templates need `toString` to print a value. */
const secretsForTemplate = (secrets: ReadonlyMap<string, string>): GoMap =>
  new GoMap(
    '[]uint8',
    [...secrets].map(([key, value]) => {
      const bytes = [...Buffer.from(value)].map((byte) => new GoInt('uint8', byte));
      return [key, new GoSlice('uint8', bytes)];
    }),
  );

const commitForCondition = ({ message, author, date, tags }: CommitMetadata): object => ({
  Message: message,
  Author: author,
  Date: GoTime.fromDate(date),
  Tags: [...tags],
});

const commitForTemplate = ({ message, author, date, tags }: CommitMetadata): GoStruct =>
  new GoStruct('shared.CommitMetadata', [
    { name: 'Message', type: 'string', value: message },
    { name: 'Author', type: 'string', value: author },
    { name: 'Date', type: 'time.Time', value: goTime(date) },
    { name: 'Tags', type: '[]string', value: stringSlice(tags) },
  ]);

/** The value of a Helm parameter; the application comes before the chart. */
const parameterValue = ({ helm, helmParameterOverrides = [] }: AppDetails, name: string): string =>
  [...helmParameterOverrides, ...(helm?.parameters ?? [])].find((parameter) => parameter.name === name)
    ?.value ?? '';

const fileParameterPath = ({ helm }: AppDetails, name: string): string =>
  helm?.fileParameters?.find((parameter) => parameter.name === name)?.path ?? '';

function detailsForCondition(details: AppDetails): object {
  const { type, helm, helmParameterOverrides = [], kustomize, directory } = details;
  const parameters = (list: readonly HelmParameter[] = []): object[] =>
    list.map(({ name = '', value = '', forceString = false }) => ({
      Name: name,
      Value: value,
      ForceString: forceString,
    }));
  return {
    Type: type,
    Helm: helm
      ? {
          HelmAppSpec: {
            Name: helm.name ?? '',
            ValueFiles: helm.valueFiles ?? [],
            Parameters: parameters(helm.parameters),
            Values: helm.values ?? '',
            FileParameters: (helm.fileParameters ?? []).map(({ name = '', path = '' }) => ({
              Name: name,
              Path: path,
            })),
          },
          HelmParameterOverrides: parameters(helmParameterOverrides),
          GetParameterValueByName: withTexts((name) => parameterValue(details, name)),
          GetFileParameterPathByName: withTexts((name) => fileParameterPath(details, name)),
        }
      : null,
    Kustomize: kustomize ? { Images: kustomize.images ?? [] } : null,
    Directory: directory ? {} : null,
  };
}

function detailsForTemplate(details: AppDetails): GoStruct {
  const { type, helm, kustomize, directory } = details;
  const [helmType, kustomizeType, directoryType] = [
    '*shared.CustomHelmAppSpec',
    '*apiclient.KustomizeAppSpec',
    '*apiclient.DirectoryAppSpec',
  ];
  const images = { name: 'Images', type: '[]string', value: stringSlice(kustomize?.images ?? []) };
  return new GoStruct('shared.AppDetail', [
    { name: 'Type', type: 'string', value: type },
    { name: 'Helm', type: helmType, value: helm ? helmForTemplate(helmType, details) : new GoNil(helmType) },
    {
      name: 'Kustomize',
      type: kustomizeType,
      value: kustomize ? new GoStruct(kustomizeType, [images]) : new GoNil(kustomizeType),
    },
    {
      name: 'Directory',
      type: directoryType,
      value: directory ? new GoStruct(directoryType, []) : new GoNil(directoryType),
    },
  ]);
}

function helmForTemplate(type: string, details: AppDetails): GoStruct {
  const { helm = {}, helmParameterOverrides = [] } = details;
  const parameters = (elem: string, list: readonly HelmParameter[] = []): GoSlice =>
    new GoSlice(
      elem,
      list.map(
        ({ name = '', value = '', forceString = false }) =>
          new GoStruct(elem, [
            { name: 'Name', type: 'string', value: name },
            { name: 'Value', type: 'string', value },
            { name: 'ForceString', type: 'bool', value: forceString },
          ]),
      ),
    );
  const files = (helm.fileParameters ?? []).map(
    ({ name = '', path = '' }) =>
      new GoStruct('*v1alpha1.HelmFileParameter', [
        { name: 'Name', type: 'string', value: name },
        { name: 'Path', type: 'string', value: path },
      ]),
  );
  const chart = new GoStruct('apiclient.HelmAppSpec', [
    { name: 'Name', type: 'string', value: helm.name ?? '' },
    { name: 'ValueFiles', type: '[]string', value: stringSlice(helm.valueFiles ?? []) },
    {
      name: 'Parameters',
      type: '[]*v1alpha1.HelmParameter',
      value: parameters('*v1alpha1.HelmParameter', helm.parameters),
    },
    { name: 'Values', type: 'string', value: helm.values ?? '' },
    {
      name: 'FileParameters',
      type: '[]*v1alpha1.HelmFileParameter',
      value: new GoSlice('*v1alpha1.HelmFileParameter', files),
    },
  ]);
  return new GoStruct(
    type,
    [
      { name: 'HelmAppSpec', type: 'apiclient.HelmAppSpec', value: chart },
      {
        name: 'HelmParameterOverrides',
        type: '[]v1alpha1.HelmParameter',
        value: parameters('v1alpha1.HelmParameter', helmParameterOverrides),
      },
    ],
    [
      [
        'GetParameterValueByName',
        defineFunction('string -> string', (_, name) => parameterValue(details, name)),
      ],
      [
        'GetFileParameterPathByName',
        defineFunction('string -> string', (_, name) => fileParameterPath(details, name)),
      ],
    ],
  );
}
