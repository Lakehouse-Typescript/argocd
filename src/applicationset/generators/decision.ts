/** One set of parameters for each cluster that a resource of another controller has chosen. */
import type { DuckTypeGenerator, LabelSelector } from '../../api/types.ts';
import { ArgoError, withContext } from '../../errors.ts';
import { goInt64, stringMap } from '../../gotemplate/index.ts';
import { getArray, getObject, isObject, type JsonObject, own, setOwn } from '../../json/index.ts';
import { type KubernetesObject, nameOf } from '../../kube/types.ts';
import { configMapData } from '../../settings/objects.ts';
import { listClusterNames, RESOURCES } from '../kubernetes.ts';
import { labelSelector } from '../label-selector.ts';
import { type Params, printParam } from '../params.ts';
import type { GeneratorContext, GeneratorType } from './types.ts';

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** The cluster decision resource generator. */
export const decisionGenerator: GeneratorType<DuckTypeGenerator> = {
  async generate(spec, context) {
    const { kube, namespace, signal, logger, appSet } = context;
    const clusters = listClusterNames(context.database.getClusterSecrets(), logger);
    const configMap = await withContext(
      'error reading configMapRef',
      kube.get(RESOURCES.ConfigMap, spec.configMapRef, { namespace, signal }),
    );
    const config = configMapData(configMap);
    const objects = await readObjects(spec, config, context);
    const matchKey = config.get('matchKey') ?? '';
    if (matchKey === '') {
      logger.warn(`matchKey not found in ${nameOf(configMap)}`);
      return [];
    }
    const listKey = config.get('statusListKey') || 'clusters';
    const decisions = objects.flatMap((object) => decisionsOf(object, listKey, context));
    if (decisions.length === 0) logger.warn(`clusterDecisionResource status.${listKey} missing`);

    const byName = new Map(clusters.map(({ name, server }) => [name, server]));
    return decisions.flatMap((decision): Params[] => {
      const name = printed(own(decision, matchKey));
      const server = byName.get(name);
      if (name === '' || server === undefined) {
        logger.warn('unmatched cluster in ArgoCD', { [matchKey]: name });
        return [];
      }
      const params: Params = { name, server };
      for (const [key, value] of Object.entries(decision))
        setOwn(params, key, value === null ? '<nil>' : printed(value));
      return [withRawValues(params, spec.values, appSet.spec.goTemplate === true)];
    });
  },
  requeueAfterMs: (defaultMs) => defaultMs,
};

/** The objects that the ConfigMap and the generator describe. */
async function readObjects(
  { name = '', labelSelector: selector = {} }: DuckTypeGenerator,
  config: ReadonlyMap<string, string>,
  { kube, namespace, signal }: GeneratorContext,
): Promise<KubernetesObject[]> {
  const apiVersion = config.get('apiVersion') ?? '';
  const slash = apiVersion.indexOf('/');
  const kind = config.get('kind') ?? '';
  if (kind === '' || slash < 1)
    throw invalid('there is a problem with the apiVersion, kind or resourceName provided');
  const isSelected = selector.matchLabels !== undefined || selector.matchExpressions !== undefined;
  if ((name === '') !== isSelected)
    throw invalid('there is a problem with the definition of the ClusterDecisionResource generator');
  const type = { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1), name: kind };
  const selection =
    name === ''
      ? { labelSelector: formatSelector(selector) }
      : { fieldSelector: `metadata.name=${name.replace(/[\\,=]/g, '\\$&')}` };
  const { items } = await withContext(
    'failed to get dynamic resources',
    kube.list(type, { namespace, signal, ...selection }),
  );
  if (items.length === 0) throw new ArgoError('NOT_FOUND', 'no clusterDecisionResources found');
  return items;
}

function formatSelector(selector: LabelSelector): string {
  try {
    return labelSelector(selector).toString();
  } catch {
    // The API server refuses this and says so.
    return '<error>';
  }
}

function decisionsOf(object: KubernetesObject, listKey: string, { logger }: GeneratorContext): JsonObject[] {
  const status = getObject(object, 'status');
  if (!status) logger.warn(`clusterDecisionResource: ${nameOf(object)}, has no status`);
  return getArray(status, listKey).filter(isObject);
}

/** The value as Go prints it. Kubernetes objects have integers, unlike parameters from other JSON. */
function printed(value: unknown): string {
  return value === undefined || value === null ? '' : printParam(withIntegers(value));
}

function withIntegers(value: unknown): unknown {
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value)))
    return goInt64(value);
  if (Array.isArray(value)) return value.map(withIntegers);
  if (!isObject(value)) return value;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) setOwn(result, key, withIntegers(item));
  return result;
}

/** Adds `values` as they are: this generator does not treat them as templates. */
function withRawValues(
  params: Params,
  values: Record<string, string> | undefined,
  isGoTemplate: boolean,
): Params {
  const entries = Object.entries(values ?? {});
  if (!isGoTemplate) for (const [key, value] of entries) setOwn(params, `values.${key}`, value);
  else if (entries.length > 0) params['values'] = stringMap(entries);
  return params;
}
