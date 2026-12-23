/** Runs generators: from the `generators` of an ApplicationSet to parameters. */
import type {
  ApplicationSetGenerator,
  ApplicationSetNestedGenerator,
  ApplicationSetTemplate,
  MatrixGenerator,
  MergeGenerator,
} from '../../api/types.ts';
import { ArgoError, wrapError } from '../../errors.ts';
import { stringifyJson } from '../../json/index.ts';
import type { Selector } from '../../kube/selector.ts';
import { labelSelector } from '../label-selector.ts';
import { flattenParams, type Params } from '../params.ts';
import { Renderer, renderGenerator } from '../render.ts';
import { decode, encode, fillEmpty } from '../schema.ts';
import { clusterGenerator } from './cluster.ts';
import { matrixParams, mergedParams } from './combine.ts';
import { decisionGenerator } from './decision.ts';
import { listGenerator } from './list.ts';
import { pluginGenerator } from './plugin.ts';
import { pullRequestGenerator } from './pull-request.ts';
import { gitGenerator, ociGenerator } from './repository.ts';
import { scmProviderGenerator } from './scm-provider.ts';
import type { CommonSpec, GeneratorContext, GeneratorType, SimpleKind } from './types.ts';

export type { GeneratorContext, GeneratorServices } from './types.ts';

/** A generator that is set in a specification. */
interface Bound {
  readonly template: ApplicationSetTemplate | undefined;
  generate(context: GeneratorContext): Promise<Params[]>;
  requeueAfterMs(defaultMs: number): number;
}

type Bind = (generator: ApplicationSetGenerator) => Bound | undefined;

const simple =
  <K extends SimpleKind>(kind: K, type: GeneratorType<NonNullable<ApplicationSetGenerator[K]>>): Bind =>
  (generator) => {
    const spec = generator[kind];
    if (!spec) return undefined;
    const { template, requeueAfterSeconds }: CommonSpec = spec;
    return {
      template,
      generate: (context) => type.generate(spec, context),
      requeueAfterMs: (defaultMs) =>
        requeueAfterSeconds === undefined ? type.requeueAfterMs(defaultMs) : requeueAfterSeconds * 1000,
    };
  };

const childrenRequeueAfterMs = (
  children: ApplicationSetNestedGenerator[] | null,
  defaultMs: number,
): number =>
  requeueAfterMs(
    (children ?? []).map((child) => nestedGenerator(child)),
    defaultMs,
  );

const MERGE_ERROR = 'error converting to nested merge generator';
const MERGE_IN_MATRIX_ERROR = `error retrieving merge generator: ${MERGE_ERROR}`;

const matrix: Bind = ({ matrix: spec }) =>
  spec && {
    template: spec.template,
    generate: (context) =>
      matrixParams(
        spec,
        context,
        async (child, params) => runChild(nestedGenerator(child, MERGE_IN_MATRIX_ERROR), params, context),
        // Only what is left after decoding counts: nested generators have no templates of their own.
        (child) => stringifyJson(nestedGenerator(child)).includes('{{'),
      ),
    requeueAfterMs: (defaultMs) => childrenRequeueAfterMs(spec.generators, defaultMs),
  };

const merge: Bind = ({ merge: spec }) =>
  spec && {
    template: spec.template,
    generate: (context) =>
      mergedParams(spec, context, async (child) =>
        runChild(nestedGenerator(child, MERGE_ERROR), {}, context),
      ),
    requeueAfterMs: (defaultMs) => childrenRequeueAfterMs(spec.generators, defaultMs),
  };

/** All kinds in the order in which the original runs them. */
const KINDS: readonly Bind[] = [
  simple('list', listGenerator),
  simple('clusters', clusterGenerator),
  simple('git', gitGenerator),
  simple('scmProvider', scmProviderGenerator),
  simple('clusterDecisionResource', decisionGenerator),
  simple('pullRequest', pullRequestGenerator),
  matrix,
  merge,
  simple('plugin', pluginGenerator),
  simple('oci', ociGenerator),
];

const bound = (generator: ApplicationSetGenerator): Bound[] =>
  KINDS.map((bind) => bind(generator)).filter((found) => found !== undefined);

/** What a generator gives: parameters, and the template to use them in. */
export interface GeneratorResult {
  readonly params: Params[];
  readonly template: ApplicationSetTemplate;
}

/**
 * Runs a generator.
 *
 * @param template The template of the ApplicationSet; it fills in what the template of the generator leaves empty.
 * @param params Parameters of another generator that are put into this one first.
 */
export async function runGenerator(
  generator: ApplicationSetGenerator,
  template: ApplicationSetTemplate,
  params: Params,
  context: GeneratorContext,
): Promise<GeneratorResult[]> {
  const selector = postSelector(generator);
  const results: GeneratorResult[] = [];
  for (const { template: own } of bound(generator)) {
    results.push({
      params: [],
      template: own ? fillEmpty(own, template, 'ApplicationSetTemplate') : template,
    });
  }
  if (results.length === 0) return results;
  const rendered = renderGenerator(generator, new Renderer(params, context.appSet.spec));
  for (const [index, { generate }] of bound(complete(rendered)).entries()) {
    const found = await generate(context);
    const selected = selector ? found.filter((set) => selector.matches(flattenParams(set))) : found;
    results[index]?.params.push(...selected);
  }
  return results;
}

/** The parameters that a generator gives as it is: without its selector, and with its placeholders. */
export async function plainParams(
  generator: ApplicationSetGenerator,
  context: GeneratorContext,
): Promise<Params[]> {
  const sets: Params[][] = [];
  for (const { generate } of bound(complete(generator))) sets.push(await generate(context));
  return sets.flat();
}

/** Generators rely on the fields that must be there, such as names, even when they are empty. */
const complete = (generator: ApplicationSetGenerator): ApplicationSetGenerator =>
  encode(generator, 'ApplicationSetGenerator');

/** Selects among the parameters that a generator gives. */
function postSelector(generator: ApplicationSetGenerator): Selector | undefined {
  if (!generator.selector) return undefined;
  try {
    return labelSelector(generator.selector, { anyValue: true });
  } catch (error) {
    throw wrapError('error parsing label selector', error);
  }
}

async function runChild(
  generator: ApplicationSetGenerator,
  params: Params,
  context: GeneratorContext,
): Promise<Params[]> {
  let results: GeneratorResult[];
  try {
    results = await runGenerator(generator, EMPTY_TEMPLATE, params, context);
  } catch (error) {
    throw wrapError('child generator returned an error on parameter generation', error);
  }
  const [result, ...more] = results;
  if (!result) throw new ArgoError('INVALID_ARGUMENT', 'child generator generated no parameters');
  if (more.length > 0)
    throw new ArgoError('INVALID_ARGUMENT', 'found more than one generator in matrix.Generators');
  return result.params;
}

const EMPTY_TEMPLATE: ApplicationSetTemplate = { metadata: {}, spec: { destination: {}, project: '' } };

/**
 * The generator that an entry of a matrix or merge generator describes. Those inside such an entry are free-form JSON
 * for Kubernetes, so they are decoded only here.
 *
 * @param mergeError Put before the error of a merge generator that cannot be decoded. Without it, what cannot be
 * decoded is left out.
 */
export function nestedGenerator(
  { matrix: rawMatrix, merge: rawMerge, ...rest }: ApplicationSetNestedGenerator,
  mergeError?: string,
): ApplicationSetGenerator {
  const isLenient = mergeError === undefined;
  let nestedMatrix: MatrixGenerator | undefined;
  let nestedMerge: MergeGenerator | undefined;
  try {
    if (rawMatrix !== undefined) nestedMatrix = decode(rawMatrix, 'NestedMatrixGenerator');
  } catch (error) {
    if (!isLenient) throw error;
  }
  try {
    if (rawMerge !== undefined) nestedMerge = decode(rawMerge, 'NestedMergeGenerator');
  } catch (error) {
    if (!isLenient) throw wrapError(mergeError, error);
  }
  return {
    ...rest,
    ...(nestedMatrix && { matrix: nestedMatrix }),
    ...(nestedMerge && { merge: nestedMerge }),
  };
}

/**
 * When to run the generators again, in milliseconds; 0 when none of them asks for it.
 *
 * @param defaultMs For Git, OCI and cluster decision generators that do not say so themselves.
 */
export function requeueAfterMs(generators: readonly ApplicationSetGenerator[], defaultMs: number): number {
  const times = generators
    .flatMap(bound)
    .map((generator) => generator.requeueAfterMs(defaultMs))
    .filter((time) => time !== 0);
  return times.length > 0 ? Math.min(...times) : 0;
}
