/** Puts parameters into templates: Go templates, or simple `{{name}}` placeholders. */
import type {
  Application,
  ApplicationSetGenerator,
  ApplicationSetNestedGenerator,
  ApplicationSetSyncPolicy,
} from '../api/types.ts';
import { RESOURCES_FINALIZER } from '../application/index.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import {
  applicationSetFunctions,
  parseTemplate,
  type Template,
  toGoValue,
  type Value,
} from '../gotemplate/index.ts';
import { quote } from '../gotemplate/strconv.ts';
import { trimSpace } from '../gotemplate/text.ts';
import { isObject, type JsonObject, own, setOwn } from '../json/index.ts';
import { parseYaml, stringifyYaml } from '../yaml/index.ts';
import type { Params } from './params.ts';

const FUNCTIONS = applicationSetFunctions({ parseYaml, stringifyYaml });
const MAX_CACHED_TEMPLATES = 1000;

/** The part of an ApplicationSet that decides how its templates are read. */
export interface TemplateMode {
  goTemplate?: boolean;
  /** Such as `missingkey=error`. */
  goTemplateOptions?: string[];
}

const templates = new Map<string, Template>();

/** The same few texts are rendered for every set of parameters, so parsed templates are kept. */
function goTemplate(text: string, options: readonly string[]): Template {
  const key = JSON.stringify([text, ...options]);
  let template = templates.get(key);
  if (template) templates.delete(key);
  else {
    template = parseTemplate('base', text, { functions: FUNCTIONS, options });
    if (templates.size >= MAX_CACHED_TEMPLATES) {
      const [oldest] = templates.keys();
      if (oldest !== undefined) templates.delete(oldest);
    }
  }
  templates.set(key, template);
  return template;
}

/** Renders texts with one set of parameters. */
export class Renderer {
  readonly #params: Params;
  readonly #options: readonly string[] | undefined;
  /** Shared by all texts: a template can change nested parameters with `set`, and the next one sees that. */
  #data: Value | undefined;

  constructor(params: Params, mode: TemplateMode) {
    this.#params = params;
    this.#options = mode.goTemplate ? (mode.goTemplateOptions ?? []) : undefined;
  }

  /** True when there is nothing to put into templates. */
  get isEmpty(): boolean {
    return Object.keys(this.#params).length === 0;
  }

  /**
   * Renders one text. Placeholders without a parameter stay as they are, in Go templates the options decide.
   *
   * @param options Options to use for a Go template instead of those of the ApplicationSet.
   */
  text(text: string, options = this.#options): string {
    if (options === undefined) return replacePlaceholders(text, this.#params);
    // Without an action the text is its own result.
    if (!text.includes('{{') && options.length === 0) return text;
    let template: Template;
    try {
      template = goTemplate(text, options);
    } catch (error) {
      throw wrapError(`failed to parse template ${text}`, error);
    }
    this.#data ??= toGoValue(this.#params);
    try {
      return template.execute(this.#data);
    } catch (error) {
      throw wrapError(`failed to execute go template ${text}`, error);
    }
  }

  /** Renders all texts in an object, those of map keys included. Fields that are `null` are left out. */
  object(value: JsonObject): JsonObject {
    return this.#object(value, false);
  }

  /** Renders a field that may have any JSON. */
  freeForm(value: unknown): unknown {
    try {
      return this.#json(value, true);
    } catch (error) {
      throw wrapError('failed to deeply replace JSON field contents', error);
    }
  }

  #object(value: JsonObject, isFreeForm: boolean): JsonObject {
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === null || item === undefined) continue;
      const rendered =
        !isFreeForm && isFreeFormField(key, item) ? this.freeForm(item) : this.#json(item, isFreeForm);
      setOwn(result, this.text(key), rendered);
    }
    return result;
  }

  #json(value: unknown, isFreeForm: boolean): unknown {
    if (typeof value === 'string') return this.text(value);
    // The original decodes free-form JSON into float64.
    if (typeof value === 'bigint') return isFreeForm ? Number(value) : value;
    if (Array.isArray(value)) return value.map((item) => this.#json(item, isFreeForm));
    return isObject(value) ? this.#object(value, isFreeForm) : value;
  }

  /**
   * Renders `values` of a generator. A value with a parameter that does not exist stays as it is: it may be one that
   * the generator itself provides.
   */
  generatorValues(values: Record<string, string>): Record<string, string> {
    const options = this.#options && [
      ...this.#options.filter((option) => !option.startsWith('missingkey=')),
      'missingkey=error',
    ];
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
      try {
        setOwn(result, key, this.text(value, options));
      } catch (error) {
        if (!isMissingKey(error)) throw wrapError(`failed to pre-resolve Values key ${quote(key)}`, error);
        setOwn(result, key, value);
      }
    }
    return result;
  }
}

/** True for the values of Helm, the elements of a list generator and the parameters of a plugin generator. */
const isFreeFormField = (name: string, value: unknown): boolean =>
  name === 'elements' ? Array.isArray(value) : /^(valuesObject|parameters)$/.test(name) && isObject(value);

const isMissingKey = (error: unknown): boolean =>
  /map has no entry for key|can't evaluate field/.test(errorMessage(error));

/** True when a line of the text has a placeholder. */
const hasPlaceholder = (text: string): boolean =>
  text.includes('{{') &&
  text.split('\n').some((line) => {
    const start = line.indexOf('{{');
    return start >= 0 && line.lastIndexOf('}}') >= start + 2;
  });

function replacePlaceholders(text: string, params: Params): string {
  if (!hasPlaceholder(text)) return text;
  const parts: string[] = [];
  let position = 0;
  for (;;) {
    const start = text.indexOf('{{', position);
    if (start < 0) break;
    const end = text.indexOf('}}', start + 2);
    if (end < 0) {
      const rest = quote(text.slice(start + 2));
      throw new ArgoError(
        'TEMPLATE_FAILED',
        `invalid template: Cannot find end tag="}}" in the template=${quote(text)} starting from ${rest}`,
      );
    }
    const name = trimSpace(text.slice(start + 2, end));
    const value = name === '' ? undefined : own(params, name);
    parts.push(text.slice(position, start), typeof value === 'string' ? value : text.slice(start, end + 2));
    position = end + 2;
  }
  return parts.join('') + text.slice(position);
}

/**
 * Renders the template of an Application. Without parameters the template is the result. Otherwise the Application
 * gets the finalizer that deletes its resources with it, unless it names other finalizers or the policy preserves
 * resources.
 */
export function renderApplication(
  template: Application,
  policy: ApplicationSetSyncPolicy | undefined,
  renderer: Renderer,
): Application {
  if (renderer.isEmpty) return template;
  const application = renderer.object({ ...template }) as { metadata?: Application['metadata'] };
  const metadata = application.metadata ?? {};
  if (!policy?.preserveResourcesOnDeletion && !metadata.finalizers?.length)
    metadata.finalizers = [RESOURCES_FINALIZER];
  return { ...application, metadata } as Application;
}

/** Puts parameters of one generator into another one, as the matrix generator does with its second child. */
export function renderGenerator(
  generator: ApplicationSetGenerator,
  renderer: Renderer,
): ApplicationSetGenerator {
  if (renderer.isEmpty) return generator;
  try {
    const { matrix, merge, ...rest } = generator;
    return {
      ...renderSimpleGenerator(rest, renderer),
      ...(matrix && { matrix: renderChildren(matrix, renderer) }),
      ...(merge && { merge: renderChildren(merge, renderer) }),
    };
  } catch (error) {
    throw wrapError('failed to replace parameters in generator', error);
  }
}

function renderChildren<T extends { generators: ApplicationSetNestedGenerator[] | null }>(
  parent: T,
  renderer: Renderer,
): T {
  const { generators, ...rest } = parent;
  return {
    ...renderer.object(rest),
    generators: generators?.map((child) => renderSimpleGenerator(child, renderer)) ?? [],
  } as T;
}

/** Renders a generator in which `values` can only be those of the generator itself. */
function renderSimpleGenerator<T extends object>(generator: T, renderer: Renderer): T {
  const result: JsonObject = {};
  for (const [kind, spec] of Object.entries(generator)) {
    if (!isObject(spec)) continue;
    const { values, ...rest } = spec;
    if (kind === 'matrix' || kind === 'merge') result[kind] = renderer.freeForm(spec);
    else if (isObject(values))
      result[kind] = {
        ...renderer.object(rest),
        values: renderer.generatorValues(values as Record<string, string>),
      };
    else result[kind] = renderer.object(spec);
  }
  return result as T;
}
