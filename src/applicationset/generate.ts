/** Generates the Applications of an ApplicationSet. */
import type { Application, ApplicationSet, ApplicationSetTemplate } from '../api/types.ts';
import { ArgoError, isArgoError, wrapError } from '../errors.ts';
import { Budget, DEFAULT_LIMITS } from '../gotemplate/context.ts';
import { decodeJson } from '../gotemplate/json.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getObject, isObject, own, parseJson, stringifyJson } from '../json/index.ts';
import { applyStrategicPatch } from '../kube/strategic-merge.ts';
import { type StructSchema, structForKind } from '../kube/typed.ts';
import type { Logger } from '../log.ts';
import { parseYaml } from '../yaml/index.ts';
import { type GeneratorContext, type GeneratorResult, runGenerator } from './generators/index.ts';
import type { Params } from './params.ts';
import { Renderer, renderApplication } from './render.ts';
import { decode, encode } from './schema.ts';

/** Why Applications could not be generated; also the reason in the conditions of the ApplicationSet. */
export type GenerationFailure = 'ApplicationGenerationFromParamsError' | 'RenderTemplateParamsError';

/** The Applications of an ApplicationSet. */
export interface Generation {
  readonly applications: Application[];
  /** The first error. The Applications are incomplete then. */
  readonly failure?: { readonly reason: GenerationFailure; readonly error: ArgoError };
}

/** Runs all generators and renders the template for every set of parameters. Errors of single parts are logged. */
export async function generateApplications(
  context: GeneratorContext,
  logger: Logger = context.logger,
): Promise<Generation> {
  const { appSet } = context;
  const applications: Application[] = [];
  let failure: Generation['failure'];
  const fail = (reason: GenerationFailure, error: unknown): void => {
    if (isArgoError(error, 'ABORTED')) throw error;
    const known =
      error instanceof ArgoError ? error : new ArgoError('INTERNAL', String(error), { cause: error });
    logger.error('error generating application from params', { error: known.message });
    failure ??= { reason, error: known };
  };
  for (const generator of appSet.spec.generators ?? []) {
    let results: GeneratorResult[];
    try {
      results = await runGenerator(generator, appSet.spec.template, {}, context);
    } catch (error) {
      fail('ApplicationGenerationFromParamsError', error);
      continue;
    }
    for (const { template, params } of results) {
      const application = templateApplication(template);
      for (const set of params) {
        try {
          applications.push(renderOne(application, appSet, set));
        } catch (error) {
          fail('RenderTemplateParamsError', error);
        }
      }
    }
    logger.info(`generated ${applications.length} applications`);
  }
  return { applications, ...(failure && { failure }) };
}

/** The Application that a template describes, with its placeholders. */
const templateApplication = ({ metadata, spec }: ApplicationSetTemplate): Application => ({
  metadata,
  spec,
});

function renderOne(template: Application, appSet: ApplicationSet, params: Params): Application {
  const { syncPolicy, templatePatch } = appSet.spec;
  const renderer = new Renderer(params, appSet.spec);
  let application = decode(renderApplication(template, syncPolicy, renderer), 'Application');
  if (templatePatch !== undefined) {
    let patch: string;
    try {
      patch = renderer.text(templatePatch);
    } catch (error) {
      throw wrapError('error replacing values in templatePatch', error);
    }
    application = patchApplication(application, patch);
  }
  // An ApplicationSet must not create Applications outside of its own namespace.
  const { namespace: _, ...metadata } = application.metadata;
  const { namespace } = appSet.metadata;
  return { ...application, metadata: { ...metadata, ...(namespace && { namespace }) } };
}

/** Like the schema of the original: only the metadata has lists that are merged and not replaced. */
let applicationStruct: StructSchema | undefined;

function getApplicationStruct(): StructSchema {
  const metadata = structForKind('v1', 'ConfigMap')?.fields.get('metadata');
  applicationStruct ??= {
    name: 'v1alpha1.Application',
    fields: new Map(metadata ? [['metadata', metadata]] : []),
  };
  return applicationStruct;
}

/** Applies a strategic merge patch in YAML or JSON. The project stays as it is. */
export function patchApplication(application: Application, text: string): Application {
  const { value: patch, source } = readPatch(text);
  try {
    decode(patch ?? {}, 'Application');
  } catch (error) {
    throw wrapError(`invalid templatePatch ${quote(source)}`, error);
  }
  if (!isObject(patch)) return application;
  let patched: object;
  try {
    const object = { ...encode(application, 'Application') };
    checkValuesObjects(object, patch);
    patched = applyStrategicPatch(object, patch, { struct: getApplicationStruct() });
  } catch (error) {
    throw wrapError(`error while applying templatePatch template to json ${quote(source)}`, error);
  }
  let result: Application;
  try {
    result = decode(patched, 'Application');
  } catch (error) {
    throw wrapError('error while unmarhsalling patched application', error);
  }
  // Otherwise parameters could move an Application to a project with more rights.
  const { project: _, ...spec } = result.spec;
  const { project } = application.spec;
  return { ...result, spec: { ...spec, ...(project && { project }) } as Application['spec'] };
}

/** Reads a patch; `source` is its JSON text. */
function readPatch(text: string): { value: unknown; source: string } {
  if (!text.trimStart().startsWith('{')) {
    try {
      const value = parseYaml(text);
      return { value, source: stringifyJson(value) };
    } catch (error) {
      throw wrapError(`error while converting template to json ${quote(text)}`, error);
    }
  }
  try {
    return { value: parseJson(text), source: text };
  } catch (error) {
    throw wrapError(`invalid templatePatch ${quote(text)}`, goJsonError(text) ?? error);
  }
}

/** The error of Go for a text that is not JSON. */
function goJsonError(text: string): unknown {
  try {
    decodeJson(text, new Budget(DEFAULT_LIMITS));
    return undefined;
  } catch (error) {
    return error;
  }
}

/**
 * The original cannot merge an object or a list inside `valuesObject`, because it is free-form JSON. It fails, so
 * that nobody relies on a result.
 */
function checkValuesObjects(object: unknown, patch: unknown): void {
  for (const path of [['source'], ['sourceHydrator', 'drySource']]) {
    const values = getObject(object, 'spec', ...path, 'helm', 'valuesObject');
    const changes = getObject(patch, 'spec', ...path, 'helm', 'valuesObject');
    for (const [key, change] of Object.entries(changes ?? {})) {
      const value = own(values, key);
      const isMerged =
        (isObject(value) && isObject(change)) || (Array.isArray(value) && Array.isArray(change));
      if (isMerged)
        throw new ArgoError(
          'INVALID_ARGUMENT',
          `unable to find api field in struct RawExtension for the json field ${quote(key)}`,
        );
    }
  }
}
