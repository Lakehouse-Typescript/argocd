/** What an installation needs in its cluster: kinds, a namespace, and objects for the settings. */
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { sleep } from '../async.ts';
import { hasReason } from '../cluster/api-error.ts';
import type { KubeClient, ResourceType } from '../cluster/client.ts';
import { ArgoError, isArgoError } from '../errors.ts';
import { getArray, getString, parseJson } from '../json/index.ts';
import { type KubernetesObject, nameOf } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Options of {@link install}. */
export interface InstallOptions {
  /** Namespace of Argo CD; `argocd` by default. */
  readonly namespace?: string;
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
}

interface InstallationObjects {
  /** The definitions of Application, ApplicationSet and AppProject. */
  readonly definitions: readonly KubernetesObject[];
  /** ConfigMaps with settings, and the secret. */
  readonly settings: readonly KubernetesObject[];
}

const ASSET = new URL('../../assets/installation.json.gz', import.meta.url);
/** Longest time until the API server serves new kinds. */
const ESTABLISHED_TIMEOUT_MS = 30_000;

const DEFINITIONS: ResourceType = {
  group: 'apiextensions.k8s.io',
  version: 'v1',
  name: 'customresourcedefinitions',
  namespaced: false,
};
const NAMESPACES: ResourceType = { group: '', version: 'v1', name: 'namespaces', namespaced: false };
const core = (name: string): ResourceType => ({ group: '', version: 'v1', name, namespaced: true });

/**
 * Creates what is missing: the kinds `Application`, `ApplicationSet` and `AppProject`, the namespace, and the ConfigMaps
 * and the secret for the settings, as `kubectl apply -f install.yaml` does. It runs nothing in the cluster, and it does
 * not change what is there already.
 *
 * @returns The new objects, such as `ConfigMap/argocd-cm`.
 */
export async function install(kube: KubeClient, options: InstallOptions = {}): Promise<string[]> {
  const { namespace = 'argocd', signal, logger = silentLogger } = options;
  const { definitions, settings } = await readObjects();
  const created: string[] = [];
  const create = async (type: ResourceType, object: KubernetesObject): Promise<void> => {
    if (!(await createMissing(kube, type, object, type.namespaced === true ? namespace : '', signal))) return;
    const name = `${object.kind}/${nameOf(object)}`;
    created.push(name);
    logger.info(`created ${name}`);
  };
  await create(NAMESPACES, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } });
  await Promise.all(definitions.map((definition) => create(DEFINITIONS, definition)));
  await Promise.all(definitions.map((definition) => untilEstablished(kube, nameOf(definition), signal)));
  for (const object of settings)
    await create(core(object.kind === 'Secret' ? 'secrets' : 'configmaps'), object);
  return created;
}

async function readObjects(): Promise<InstallationObjects> {
  const text = await promisify(gunzip)(await readFile(ASSET));
  return parseJson(text.toString()) as unknown as InstallationObjects;
}

async function createMissing(
  kube: KubeClient,
  type: ResourceType,
  object: KubernetesObject,
  namespace: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await kube.get(type, nameOf(object), { namespace, signal });
    return false;
  } catch (error) {
    if (!isArgoError(error, 'NOT_FOUND')) throw error;
  }
  try {
    await kube.create(type, object, { namespace, signal });
    return true;
  } catch (error) {
    // Somebody else was faster.
    if (hasReason(error, 'AlreadyExists')) return false;
    throw error;
  }
}

/** Waits until the API server serves a kind. */
async function untilEstablished(
  kube: KubeClient,
  name: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const end = Date.now() + ESTABLISHED_TIMEOUT_MS;
  for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
    const { status } = await kube.get(DEFINITIONS, name, { signal });
    const isEstablished = getArray(status, 'conditions').some(
      (condition) =>
        getString(condition, 'type') === 'Established' && getString(condition, 'status') === 'True',
    );
    if (isEstablished) return;
    if (Date.now() > end) throw new ArgoError('TIMEOUT', `the cluster does not serve ${name}`);
    await sleep(delay, signal);
  }
}
