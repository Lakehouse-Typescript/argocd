/** Compares objects of a client with the live ones, as Kubernetes would change them. */
import type { ResourceDiff } from '../../api/types.ts';
import { COMPARE_OPTIONS_ANNOTATION } from '../../application/index.ts';
import type { KubeClient } from '../../cluster/client.ts';
import { stateDiffs } from '../../controller/state-diff.ts';
import { hideSecretData } from '../../diff/index.ts';
import { ArgoError, errorMessage } from '../../errors.ts';
import { isObject, stringifyJson } from '../../json/index.ts';
import { annotationOf, gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../../kube/types.ts';
import { parseUserJson } from '../../repo/json-text.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { StatusError } from '../../settings/index.ts';
import { TypeParser } from '../../smd/index.ts';
import { invalid, type Parts, step } from './context.ts';
import { jsonTypeOf } from './json-patch.ts';
import { isSecret } from './manifests.ts';

/** How long the schema of a cluster is kept. Reading it takes a second or two. */
const SCHEMA_TTL = 60_000;

const schemas = new WeakMap<KubeClient, { readonly types: Promise<TypeParser>; readonly loadedAt: number }>();

/** The types that a cluster knows. */
function typesOf(client: KubeClient): Promise<TypeParser> {
  const known = schemas.get(client);
  if (known !== undefined && performance.now() - known.loadedAt < SCHEMA_TTL) return known.types;
  // Others may wait for the same answer, so that it does not depend on the signal of one call.
  const types = client
    .requestJson({ path: '/openapi/v2' })
    .then((document) => TypeParser.fromOpenApi(document));
  schemas.set(client, { types, loadedAt: performance.now() });
  types.catch(() => schemas.delete(client));
  return types;
}

/** Reads an object as it is in a cluster; nothing for an empty text and `null`. */
function parseObject(text: string): KubernetesObject | undefined {
  if (text === '' || text === 'null') return undefined;
  const object = parseUserJson(text);
  if (!isObject(object))
    throw invalid(
      `json: cannot unmarshal ${jsonTypeOf(object)} into Go value of type map[string]interface {}`,
    );
  if (!gvkOf(object).kind) throw invalid(`Object 'Kind' is missing in '${text}'`);
  return object;
}

/** Compares each live resource with the manifest at the same position. */
export async function diffOnServer(
  parts: Parts,
  query: messages.ApplicationServerSideDiffQuery,
  call: ServerCall,
): Promise<messages.ApplicationServerSideDiffResponse> {
  const { context, finder, states } = parts;
  const { settings, database, clusters, logger } = context;
  const { appName, appNamespace, project } = query;
  const { application } = await step('error getting application', () =>
    finder.known(call, 'get', { name: appName, appNamespace, project }),
  );
  const cluster = await step('error getting destination cluster', () =>
    database.getDestinationCluster(application.spec.destination),
  );
  const { client, operations } = clusters.get(cluster);
  const types = await step('failed to get OpenAPI schema', () => typesOf(client));
  const managed = await step('error getting managed resources', () =>
    states.managedResources(application, call),
  );
  const { liveResources = [], targetManifests = [] } = query;
  const managedKeys = new Set(managed.map(keyOf));
  const lives = await Promise.all(
    liveResources.map((resource) => liveObject(resource, managedKeys, application.metadata.name ?? '')),
  );
  const targets = await Promise.all(
    targetManifests.map((manifest, index) =>
      step(`error unmarshaling target manifest ${index}`, () => parseObject(manifest)),
    ),
  );

  const compareOptions = (annotationOf(application, COMPARE_OPTIONS_ANNOTATION) ?? '').split(',');
  const pairs = targets.map((target, index) => ({ target, live: lives[index] }));
  const diffs = await step('error performing state diffs', () =>
    stateDiffs(pairs, {
      ignoreDifferences: application.spec.ignoreDifferences ?? [],
      overrides: settings.getResourceOverrides(),
      ignoreAggregatedRoles: false,
      appLabelKey: settings.getAppInstanceLabelKey(),
      // Without the setting, the original leaves the tracking information here as it is, like for labels.
      trackingMethod: settings.getSettings().trackingMethod || 'label',
      types,
      serverSide: {
        dryRun: (object, manager, signal) => onlyText(operations.dryRunApply(object, manager, signal)),
        includeMutationWebhook: compareOptions.some(
          (option) => option.trim() === 'IncludeMutationWebhook=true',
        ),
      },
      logger,
      signal: call.signal,
    }),
  );

  const items = diffs.map(({ modified, normalizedLive, predictedLive }, index): ResourceDiff => {
    const { target, live } = pairs[index] ?? {};
    const states = { targetState: predictedLive, liveState: normalizedLive };
    // What the client says about the kind of the resource must not decide about this.
    const isHidden = isSecret(target) || isSecret(live);
    return {
      ...describe(liveResources[index], target),
      ...(isHidden ? hidden(states, settings.getSensitiveAnnotations()) : states),
      modified,
    };
  });
  const modified = items.some((item) => item.modified);
  logger.info(`ServerSideDiff completed with ${items.length} results, overall modified: ${modified}`);
  return { items, modified };
}

/** The original runs `kubectl` for this and only has the text of its errors: a refusal has no status of its own. */
async function onlyText<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new ArgoError('KUBERNETES_API', errorMessage(error));
  }
}

const keyOf = ({
  group = '',
  kind = '',
  namespace = '',
  name = '',
}: Pick<ResourceDiff, 'group' | 'kind' | 'namespace' | 'name'>): string =>
  JSON.stringify([group, kind, namespace, name]);

/** The live object that a client has sent. It has to be the resource it claims to be, and part of the application. */
async function liveObject(
  resource: ResourceDiff,
  managedKeys: ReadonlySet<string>,
  application: string,
): Promise<KubernetesObject | undefined> {
  const { group = '', kind = '', namespace = '', name = '', liveState = '' } = resource;
  const live = await step(`error unmarshaling live state for ${kind}/${name}`, () => parseObject(liveState));
  if (live === undefined) return undefined;
  const gvk = gvkOf(live);
  const facts = [
    ['name', name, nameOf(live)],
    ['namespace', namespace, namespaceOf(live)],
    ['group', group, gvk.group],
    ['kind', kind, gvk.kind],
  ] as const;
  for (const [what, expected, actual] of facts) {
    if (expected === actual) continue;
    const message = `${what} mismatch: expected ${expected}, got ${actual} for live resource ${group}/${kind}/${name}`;
    throw new StatusError('InvalidArgument', message);
  }
  if (!managedKeys.has(keyOf(resource))) {
    const message = `${group}/${kind} ${name} not found as part of application ${application}`;
    throw new StatusError('PermissionDenied', message);
  }
  return live;
}

/** What the answer says about a resource beside its states. */
function describe(resource: ResourceDiff | undefined, target: KubernetesObject | undefined): ResourceDiff {
  if (resource === undefined) {
    const { group, kind } = gvkOf(target);
    return { group, kind, namespace: namespaceOf(target), name: nameOf(target) };
  }
  const { group = '', kind = '', namespace = '', name = '', hook = false, resourceVersion = '' } = resource;
  return { group, kind, namespace, name, hook, resourceVersion };
}

function hidden(
  states: Required<Pick<ResourceDiff, 'targetState' | 'liveState'>>,
  annotations: readonly string[],
): Pick<ResourceDiff, 'targetState' | 'liveState'> {
  const read = (state: string): KubernetesObject | undefined => {
    const object = state === '' ? null : parseUserJson(state);
    return isObject(object) ? object : undefined;
  };
  const { target, live } = hideSecretData(read(states.targetState), read(states.liveState), annotations);
  return {
    targetState: target ? stringifyJson(target) : states.targetState,
    liveState: live ? stringifyJson(live) : states.liveState,
  };
}
