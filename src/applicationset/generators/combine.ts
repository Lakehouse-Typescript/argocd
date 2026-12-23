/** The generators that combine the parameters of others. */
import type { MatrixGenerator, MergeGenerator } from '../../api/types.ts';
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { own, setOwn } from '../../json/index.ts';
import { cloneParams, combineTexts, encodeParam, mergeParams, type Params } from '../params.ts';
import type { GeneratorContext } from './types.ts';

type Child = NonNullable<MatrixGenerator['generators']>[number];

/** Runs a child generator with the parameters of another one put into it. */
type RunChild = (child: Child, params: Params) => Promise<Params[]>;

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/**
 * The matrix generator: every combination of the parameters of two generators.
 *
 * @param hasTemplate True for a child on which the parameters of the other one can have an effect.
 */
export async function matrixParams(
  { generators }: MatrixGenerator,
  { appSet }: GeneratorContext,
  run: RunChild,
  hasTemplate: (child: Child) => boolean,
): Promise<Params[]> {
  const [first, second, ...more] = generators ?? [];
  if (!first || !second) throw invalid('found less than two generators, Matrix support only two');
  if (more.length > 0) throw invalid('found more than two generators, Matrix support only two');
  const outer = await withContext(
    'error failed to get params for first generator in matrix generator',
    run(first, {}),
  );
  const runSecond = (params: Params): Promise<Params[]> =>
    withContext('failed to get params for second generator in the matrix generator', run(second, params));
  const isConstant = !hasTemplate(second);
  const constant = isConstant && outer[0] ? await runSecond(outer[0]) : [];
  const result: Params[] = [];
  for (const params of outer) {
    const inner = isConstant ? constant.map(cloneParams) : await runSecond(params);
    for (const others of inner)
      result.push(appSet.spec.goTemplate ? mergeParams(others, params) : combined(params, others));
  }
  return result;
}

function combined(a: Params, b: Params): Params {
  try {
    return combineTexts(a, b);
  } catch (error) {
    throw wrapError('failed to combine string maps with merging params for the matrix generator', error);
  }
}

/** The merge generator: the parameters of the first generator, changed by those of the others with the same keys. */
export async function mergedParams(
  { generators, mergeKeys }: MergeGenerator,
  { appSet }: GeneratorContext,
  run: (child: Child) => Promise<Params[]>,
): Promise<Params[]> {
  const children = generators ?? [];
  if (children.length < 2) throw invalid('found less than two generators, Merge requires two or more');
  const sets: Params[][] = [];
  for (const [index, child] of children.entries()) {
    const context = `error getting param sets from generators: error getting params from generator ${index + 1} of ${children.length}`;
    sets.push(await withContext(context, run(child)));
  }
  const [base = new Map<string, Params>(), ...overrides] = sets.map((set) =>
    byMergeKey(mergeKeys ?? [], set),
  );
  for (const override of overrides) {
    for (const [key, params] of base) {
      const changes = override.get(key);
      if (changes)
        base.set(key, appSet.spec.goTemplate ? mergeParams(params, changes) : { ...params, ...changes });
    }
  }
  return [...base.values()];
}

function byMergeKey(mergeKeys: readonly string[], sets: readonly Params[]): Map<string, Params> {
  const context = 'error getting param sets by merge key';
  if (mergeKeys.length === 0)
    throw invalid(`${context}: no merge keys were specified, Merge requires at least one`);
  const result = new Map<string, Params>();
  for (const params of sets) {
    const values: Params = {};
    for (const key of mergeKeys) setOwn(values, key, own(params, key) ?? null);
    const key = encodeParam(values);
    if (result.has(key))
      throw invalid(
        `${context}: the parameters from a generator were not unique by the given mergeKeys, Merge requires all param sets to be unique. Duplicate key was ${key}`,
      );
    result.set(key, params);
  }
  return result;
}
