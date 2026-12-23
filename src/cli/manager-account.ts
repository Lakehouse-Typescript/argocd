/** The service account in a managed cluster with which Argo CD works there. */
import { retry } from '../async.ts';
import { hasReason } from '../cluster/api-error.ts';
import type { KubeClient, ResourceType } from '../cluster/client.ts';
import { ArgoError, withContext, wrapError } from '../errors.ts';
import { quote } from '../gotemplate/strconv.ts';
import { getString } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { Logger } from '../log.ts';

const RBAC = 'rbac.authorization.k8s.io';
const rbacType = (name: string, namespaced: boolean): ResourceType => ({
  group: RBAC,
  version: 'v1',
  name,
  namespaced,
});
const coreType = (name: string): ResourceType => ({ group: '', version: 'v1', name, namespaced: true });

const TYPES = {
  ClusterRole: rbacType('clusterroles', false),
  ClusterRoleBinding: rbacType('clusterrolebindings', false),
  Role: rbacType('roles', true),
  RoleBinding: rbacType('rolebindings', true),
  ServiceAccount: coreType('serviceaccounts'),
};
const SECRETS = coreType('secrets');

/** Name of the service account that is created when the user names none. */
export const MANAGER_ACCOUNT = 'argocd-manager';
const ROLE = 'argocd-manager-role';
const BINDING = 'argocd-manager-role-binding';

const ALL_RESOURCES = { apiGroups: ['*'], resources: ['*'], verbs: ['*'] };
const ALL_URLS = { nonResourceURLs: ['*'], verbs: ['*'] };

/** How long Kubernetes may take to fill in the token. */
const TOKEN_ATTEMPTS = 60;
const TOKEN_DELAY = 500;

/** Creates the account and its rights in a cluster and reads its token. */
export class ManagerAccount {
  readonly #client: KubeClient;
  readonly #log: Logger;
  readonly #signal: AbortSignal;

  constructor(client: KubeClient, log: Logger, signal: AbortSignal) {
    this.#client = client;
    this.#log = log;
    this.#signal = signal;
  }

  /** Creates the account with all rights in the cluster, or only in some namespaces. Returns its token. */
  async install(home: string, namespaces: readonly string[]): Promise<string> {
    await this.#createAccount(home);
    const subjects = [{ kind: 'ServiceAccount', name: MANAGER_ACCOUNT, namespace: home }];
    if (namespaces.length === 0) {
      await this.#upsert('ClusterRole', ROLE, '', { rules: [ALL_RESOURCES, ALL_URLS] });
      await this.#upsert('ClusterRoleBinding', BINDING, '', { roleRef: roleRef('ClusterRole'), subjects });
    }
    for (const namespace of namespaces) {
      await this.#upsert('Role', ROLE, namespace, { rules: [ALL_RESOURCES] });
      await this.#upsert('RoleBinding', BINDING, namespace, { roleRef: roleRef('Role'), subjects });
    }
    return this.token(home, MANAGER_ACCOUNT);
  }

  async #createAccount(namespace: string): Promise<void> {
    const name = quote(MANAGER_ACCOUNT);
    const place = `in namespace ${quote(namespace)}`;
    const object = {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: MANAGER_ACCOUNT, namespace },
    };
    const failure = `failed to create service account ${name} ${place}`;
    const isNew = await this.#create(TYPES.ServiceAccount, object, failure);
    this.#log.info(`ServiceAccount ${name} ${isNew ? 'created' : 'already exists'} ${place}`);
  }

  /** False when the object exists already. */
  async #create(type: ResourceType, object: KubernetesObject, failure: string): Promise<boolean> {
    const { namespace = '' } = object.metadata ?? {};
    try {
      await this.#client.create(type, object, { namespace, signal: this.#signal });
      return true;
    } catch (error) {
      if (hasReason(error, 'AlreadyExists')) return false;
      throw wrapError(failure, error);
    }
  }

  async #upsert(
    kind: keyof typeof TYPES,
    name: string,
    namespace: string,
    content: Record<string, unknown>,
  ): Promise<void> {
    const object: KubernetesObject = { apiVersion: `${RBAC}/v1`, kind, metadata: { name }, ...content };
    const label = `${kind} ${quote(namespace === '' ? name : `${namespace}/${name}`)}`;
    const options = { namespace, signal: this.#signal };
    try {
      await this.#client.create(TYPES[kind], object, options);
      this.#log.info(`${label} created`);
    } catch (error) {
      if (!hasReason(error, 'AlreadyExists')) throw wrapError(`failed to create ${label}`, error);
      await withContext(`failed to update ${label}`, this.#client.update(TYPES[kind], object, options));
      this.#log.info(`${label} updated`);
    }
  }

  /** The token of an account. Creates a secret for it when there is none. */
  async token(namespace: string, account: string): Promise<string> {
    const name = `${account}-long-lived-token`;
    const secret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name, namespace, annotations: { 'kubernetes.io/service-account.name': account } },
      type: 'kubernetes.io/service-account-token',
    };
    const failure = `failed to create secret ${quote(name)} for serviceaccount ${quote(account)}`;
    const isNew = await this.#create(SECRETS, secret, failure);
    const text = isNew ? 'Created' : 'Using existing';
    this.#log.info(`${text} bearer token secret ${quote(name)} for ServiceAccount ${quote(account)}`);
    return withContext(
      `failed to get token for serviceaccount ${quote(account)}`,
      retry(() => this.#readToken(namespace, name, account), {
        attempts: TOKEN_ATTEMPTS,
        delayMs: TOKEN_DELAY,
        isRetryable: (error) => error instanceof MissingToken,
        signal: this.#signal,
      }),
    );
  }

  /** Throws a {@link MissingToken} while the secret has no token. */
  async #readToken(namespace: string, name: string, account: string): Promise<string> {
    const secret = await withContext(
      `failed to get secret ${quote(name)} for serviceaccount ${quote(account)}`,
      this.#client.get(SECRETS, name, { namespace, signal: this.#signal }),
    );
    const token = getString(secret, 'data', 'token');
    if (token === '') throw new MissingToken('TIMEOUT', 'context deadline exceeded');
    return Buffer.from(token, 'base64').toString('utf8');
  }

  /** Deletes the account and its rights. */
  async uninstall(): Promise<void> {
    await this.#remove('ClusterRoleBinding', BINDING, '');
    await this.#remove('ClusterRole', ROLE, '');
    await this.#remove('ServiceAccount', MANAGER_ACCOUNT, 'kube-system');
  }

  async #remove(kind: keyof typeof TYPES, name: string, namespace: string): Promise<void> {
    const label = `${kind} ${quote(name)}`;
    try {
      await this.#client.delete(TYPES[kind], name, { namespace, signal: this.#signal });
      this.#log.info(`${label} deleted`);
    } catch (error) {
      if (!hasReason(error, 'NotFound')) throw wrapError(`failed to delete ${kind}`, error);
      this.#log.info(`${label}${namespace === '' ? '' : ` in namespace ${quote(namespace)}`} not found`);
    }
  }
}

/** Kubernetes has not put the token into the secret yet. */
class MissingToken extends ArgoError {}

const roleRef = (kind: string) => ({ apiGroup: RBAC, kind, name: ROLE });
