/** One set of parameters for each cluster that Argo CD knows. */
import type { ClusterGenerator, LabelSelector } from '../../api/types.ts';
import { withContext, wrapError } from '../../errors.ts';
import { sanitizeName, stringMap } from '../../gotemplate/index.ts';
import { GoSlice } from '../../gotemplate/values.ts';
import { compareStrings, setOwn } from '../../json/index.ts';
import { annotationsOf, type KubernetesObject, labelsOf } from '../../kube/types.ts';
import { IN_CLUSTER_NAME, IN_CLUSTER_SERVER } from '../../settings/clusters.ts';
import { secretData } from '../../settings/objects.ts';
import { labelSelector } from '../label-selector.ts';
import type { Params } from '../params.ts';
import { addValues, type GeneratorContext, type GeneratorType } from './types.ts';

/** The cluster generator. */
export const clusterGenerator: GeneratorType<ClusterGenerator> = {
  async generate({ selector = {}, values, flatList }, context) {
    const secrets = await withContext('error getting cluster secrets', selectSecrets(selector, context));
    const clusters = secrets.map((secret) => {
      const params = clusterParams(secret, context.appSet.spec.goTemplate === true);
      return withValues(params, values, context, 'cluster');
    });
    // The cluster of Argo CD itself may have no secret, and then no labels to select it by.
    const isSelective = selector.matchExpressions?.length || Object.keys(selector.matchLabels ?? {}).length;
    if (!isSelective && !secrets.some((secret) => secretData(secret).get('server') === IN_CLUSTER_SERVER)) {
      const params = {
        name: IN_CLUSTER_NAME,
        nameNormalized: IN_CLUSTER_NAME,
        server: IN_CLUSTER_SERVER,
        project: '',
      };
      clusters.push(withValues(params, values, context, 'local cluster'));
    }
    return flatList ? [{ clusters: new GoSlice('map[string]interface {}', clusters) }] : clusters;
  },
  // A change of a cluster secret starts a reconciliation.
  requeueAfterMs: () => 0,
};

function withValues(
  params: Params,
  values: Record<string, string> | undefined,
  context: GeneratorContext,
  what: string,
): Params {
  try {
    return addValues(params, values, context);
  } catch (error) {
    throw wrapError(`error appending templated values for ${what}`, error);
  }
}

/** Secrets of the selected clusters in the order of their names. The last one wins when two have the same name. */
async function selectSecrets(
  selector: LabelSelector,
  { database }: GeneratorContext,
): Promise<KubernetesObject[]> {
  let selected: ReturnType<typeof labelSelector>;
  try {
    selected = labelSelector(selector);
  } catch (error) {
    throw wrapError('error converting label selector', error);
  }
  const byName = new Map<string, KubernetesObject>();
  for (const secret of database.getClusterSecrets())
    if (selected.matches(labelsOf(secret))) byName.set(secretData(secret).get('name') ?? '', secret);
  return [...byName].sort(([a], [b]) => compareStrings(a, b)).map(([, secret]) => secret);
}

/**
 * Annotations that Argo CD and kubectl use for themselves. In an Application they would cause endless refreshes, or
 * show the data of the secret.
 */
const HIDDEN_ANNOTATIONS = new Set([
  'argocd.argoproj.io/refresh',
  'argocd.argoproj.io/refresh-timestamp',
  'argocd.argoproj.io/hydrate',
  'argocd.argoproj.io/hydrate-timestamp',
  'argocd.argoproj.io/tracking-id',
  'argocd.argoproj.io/installation-id',
  'kubectl.kubernetes.io/last-applied-configuration',
]);

function clusterParams(secret: KubernetesObject, isGoTemplate: boolean): Params {
  const data = secretData(secret);
  const name = data.get('name') ?? '';
  const params: Params = {
    name,
    nameNormalized: sanitizeName(name),
    server: data.get('server') ?? '',
    project: data.get('project') ?? '',
  };
  const allAnnotations = Object.entries(annotationsOf(secret));
  const annotations = allAnnotations.filter(([key]) => !HIDDEN_ANNOTATIONS.has(key));
  const labels = Object.entries(labelsOf(secret));
  if (isGoTemplate) {
    params['metadata'] = {
      ...(allAnnotations.length > 0 && { annotations: stringMap(annotations) }),
      ...(labels.length > 0 && { labels: stringMap(labels) }),
    };
  } else {
    for (const [key, value] of annotations) setOwn(params, `metadata.annotations.${key}`, value);
    for (const [key, value] of labels) setOwn(params, `metadata.labels.${key}`, value);
  }
  return params;
}
