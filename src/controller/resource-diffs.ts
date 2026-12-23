/** What the API server and the UI show of a comparison: each resource as JSON, with the values of secrets hidden. */
import type { ResourceDiff } from '../api/types.ts';
import { hideSecretData } from '../diff/index.ts';
import { withContext, wrapError } from '../errors.ts';
import { parseJson, stringifyJson, withoutEmpty } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { Comparison, ManagedResource } from './compare.ts';
import { stateDiff } from './state-diff.ts';

type Compared = Pick<ManagedResource, 'target' | 'live' | 'diff'>;

/** Turns the outcome of a comparison into what is stored for the API server. */
export const resourceDiffs = (
  comparison: Pick<Comparison, 'managedResources' | 'diffOptions' | 'isServerSide'>,
  sensitiveAnnotations: readonly string[],
): Promise<ResourceDiff[]> =>
  Promise.all(
    comparison.managedResources.map(async (resource): Promise<ResourceDiff> => {
      const { group, kind, namespace, name, isHook } = resource;
      const { target, live, diff } =
        kind === 'Secret' && group === ''
          ? await withoutSecrets(resource, comparison, sensitiveAnnotations)
          : resource;
      return withoutEmpty<ResourceDiff>({
        group,
        kind,
        namespace,
        name,
        targetState: toJson(target),
        liveState: toJson(live),
        normalizedLiveState: diff.normalizedLive,
        predictedLiveState: diff.predictedLive,
        resourceVersion: resource.live?.metadata?.resourceVersion,
        modified: diff.modified,
        hook: isHook,
      });
    }),
  );

const toJson = (object: KubernetesObject | undefined): string => (object ? stringifyJson(object) : 'null');

async function withoutSecrets(
  { target, live, diff }: Compared,
  { diffOptions, isServerSide }: Pick<Comparison, 'diffOptions' | 'isServerSide'>,
  annotations: readonly string[],
): Promise<Compared> {
  const hidden = hide(target, live, annotations);
  if (!isServerSide || !target || !live)
    return { ...hidden, diff: await withContext('error applying diff', stateDiff(hidden, diffOptions)) };
  // Another comparison would bring back the differences that the server-side one has left out.
  const outcome = hide(parseJson(diff.predictedLive), parseJson(diff.normalizedLive), annotations);
  return {
    ...hidden,
    diff: {
      modified: diff.modified,
      predictedLive: toJson(outcome.target),
      normalizedLive: toJson(outcome.live),
    },
  };
}

function hide(
  target: unknown,
  live: unknown,
  annotations: readonly string[],
): { target: KubernetesObject | undefined; live: KubernetesObject | undefined } {
  try {
    const hidden = hideSecretData(target as KubernetesObject, live as KubernetesObject, annotations);
    return { target: hidden.target ?? undefined, live: hidden.live ?? undefined };
  } catch (error) {
    throw wrapError('error hiding secret data', error);
  }
}
