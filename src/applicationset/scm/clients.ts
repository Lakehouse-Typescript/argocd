/** Creates clients for the APIs of SCM providers, with the tokens and certificates that ApplicationSets refer to. */
import type {
  BasicAuthBitbucketServer,
  BearerTokenBitbucket,
  ConfigMapKeyRef,
  SecretRef,
} from '../../api/types.ts';
import { ArgoError, isArgoError, withContext } from '../../errors.ts';
import { basicAuth } from '../../git/http.ts';
import { quote } from '../../gotemplate/strconv.ts';
import type { KubernetesObject } from '../../kube/types.ts';
import { credentialsFromSecret } from '../../settings/repository-secrets.ts';
import type { GeneratorContext } from '../generators/types.ts';
import { type ReferenceReader, referenceReader } from '../kubernetes.ts';
import { AZURE_DEVOPS_HEADERS, azureDevOpsUrl } from './azure-devops.ts';
import { BITBUCKET_CLOUD_API } from './bitbucket-cloud.ts';
import { BITBUCKET_SERVER_HEADERS, bitbucketServerApiUrl } from './bitbucket-server.ts';
import { giteaApiUrl } from './gitea.ts';
import { GITHUB_HEADERS, gitHubApiUrl } from './github.ts';
import { gitLabApiUrl } from './gitlab.ts';
import { ApiClient, type ApiOptions } from './http.ts';
import { connectionWith } from './settings.ts';

/** How to check the certificate of a server. */
export interface ServerTrust {
  readonly insecure?: boolean;
  readonly caRef?: ConfigMapKeyRef;
}

/** Either kind of login that Bitbucket has. */
export interface BitbucketLogin {
  readonly basicAuth?: BasicAuthBitbucketServer;
  readonly bearerToken?: BearerTokenBitbucket;
}

/** Creates the clients for one ApplicationSet. */
export class ScmClients {
  readonly #context: GeneratorContext;
  readonly #references: ReferenceReader;
  readonly #namespace: string;

  constructor(context: GeneratorContext) {
    this.#context = context;
    this.#references = referenceReader(context.reader, context.scm.isStrict, context.signal);
    this.#namespace = context.appSet.metadata.namespace ?? '';
  }

  /** Throws PERMISSION_DENIED unless the controller may talk to the API at this URL. */
  checkAllowed(url: string | undefined): void {
    const { isEnabled, allowedProviders } = this.#context.scm;
    if (!isEnabled) throw new ArgoError('PERMISSION_DENIED', 'scm providers are disabled');
    if (!url || allowedProviders.length === 0 || allowedProviders.includes(url)) return;
    const allowed = allowedProviders.join(', ');
    throw new ArgoError(
      'PERMISSION_DENIED',
      `scm provider not allowed: scm provider ${quote(url)} not allowed, must use one of the following: ${allowed}`,
    );
  }

  /** Reads a token from a secret in the namespace of the ApplicationSet; `''` without a reference. */
  token(ref: SecretRef | null | undefined, errorContext: string): Promise<string> {
    return withContext(errorContext, this.#references.secret(ref ?? undefined, this.#namespace));
  }

  /** A client that uses a token, `GITHUB_TOKEN`, or none. */
  gitHub(api: string | undefined, token: string): ApiClient {
    const used = token || this.#variable('GITHUB_TOKEN');
    return this.#gitHubClient(api, used ? `Bearer ${used}` : '');
  }

  /**
   * A client that acts as a GitHub App.
   *
   * @param secretName The secret with credentials for repositories in the namespace of Argo CD that has the key.
   */
  async gitHubApp(
    api: string | undefined,
    owner: string,
    secretName: string,
    errorContext: string,
  ): Promise<ApiClient> {
    const { scm, signal } = this.#context;
    const app = await withContext(errorContext, this.#readApp(secretName));
    const baseUrl = api || app.baseUrl;
    const token = await scm.tokens.gitHubApp(
      { ...app, baseUrl, repoUrl: `https://github.com/${owner}/-`, proxy: scm.proxy },
      signal,
    );
    return this.#gitHubClient(baseUrl, `token ${token}`);
  }

  #gitHubClient(api: string | undefined, authorization: string): ApiClient {
    const { scm, appSet } = this.#context;
    const { name = '', namespace = '' } = appSet.metadata;
    const { gitHubMetrics, proxy } = scm;
    return this.#client({
      baseUrl: gitHubApiUrl(api),
      headers: { ...GITHUB_HEADERS, ...(authorization && { authorization }) },
      connection: { proxy },
      observer: (request, seconds, answer) =>
        gitHubMetrics?.observe(request, seconds, answer, { namespace, name }),
    });
  }

  async #readApp(secretName: string) {
    const credentials = credentialsFromSecret(
      await withContext(`error getting creds for ${secretName}`, this.#readAppSecret(secretName)),
    );
    if (!credentials.githubAppPrivateKey)
      throw new ArgoError('NOT_FOUND', `no github app found for ${secretName}`);
    return {
      appId: credentials.githubAppID ?? 0,
      installationId: credentials.githubAppInstallationID ?? 0,
      privateKey: credentials.githubAppPrivateKey,
      baseUrl: credentials.githubAppEnterpriseBaseUrl ?? '',
    };
  }

  async #readAppSecret(name: string): Promise<KubernetesObject> {
    const { reader, namespace, signal } = this.#context;
    try {
      return await reader.get('Secret', namespace, name, signal);
    } catch (error) {
      if (!isArgoError(error, 'NOT_FOUND')) throw error;
      const message = `failed to get secret ${name}: secret ${quote(name)} not found`;
      throw new ArgoError('NOT_FOUND', message, { cause: error });
    }
  }

  /** A client that uses a token, `GITLAB_TOKEN`, or none. */
  async gitLab(api: string | undefined, token: string, trust: ServerTrust): Promise<ApiClient> {
    const used = token || this.#variable('GITLAB_TOKEN');
    return this.#client({
      baseUrl: gitLabApiUrl(api),
      headers: used ? { 'private-token': used } : {},
      connection: await this.#connection(trust),
    });
  }

  /** A client that uses a token, `GITEA_TOKEN`, or none. */
  gitea(api: string, token: string, insecure: boolean | undefined): ApiClient {
    const used = token || this.#variable('GITEA_TOKEN');
    return this.#client({
      baseUrl: giteaApiUrl(api),
      headers: used ? { authorization: `token ${used}` } : {},
      connection: { proxy: this.#context.scm.proxy, tls: { insecure } },
    });
  }

  /** A client for Bitbucket Server. */
  async bitbucketServer(api: string, login: BitbucketLogin, trust: ServerTrust): Promise<ApiClient> {
    const connection = await this.#connection(trust);
    const authorization = await this.bitbucketAuthorization(login);
    return this.#client({
      baseUrl: bitbucketServerApiUrl(api),
      headers: authorization ? { ...BITBUCKET_SERVER_HEADERS, authorization } : {},
      connection,
    });
  }

  /** A client for Bitbucket Cloud. */
  bitbucketCloud(api: string | undefined, authorization: string | undefined): ApiClient {
    return this.#client({
      baseUrl: api || BITBUCKET_CLOUD_API,
      headers: authorization ? { authorization } : {},
    });
  }

  /** The `Authorization` header for a login; `undefined` without one. */
  async bitbucketAuthorization({
    bearerToken,
    basicAuth: basic,
  }: BitbucketLogin): Promise<string | undefined> {
    if (bearerToken)
      return `Bearer ${await this.token(bearerToken.tokenRef, 'error fetching Secret Bearer token')}`;
    if (!basic) return undefined;
    return basicAuth(basic.username, await this.token(basic.passwordRef, 'error fetching Secret token'));
  }

  /** A client for an organization of Azure DevOps. */
  azureDevOps(api: string | undefined, organization: string, token: string): ApiClient {
    return this.#client({
      baseUrl: azureDevOpsUrl(api, organization),
      headers: { ...AZURE_DEVOPS_HEADERS, ...(token && { authorization: basicAuth('', token) }) },
    });
  }

  /** The connection to a server with the authorities of the controller and of the ApplicationSet. */
  async #connection({ insecure, caRef }: ServerTrust) {
    const { scm, logger } = this.#context;
    const certificates = await withContext(
      'error fetching CA certificates from ConfigMap',
      this.#references.configMap(caRef, this.#namespace),
    );
    return connectionWith(scm, insecure, certificates, logger);
  }

  #client(options: Omit<ApiOptions, 'signal'>): ApiClient {
    return new ApiClient({ ...options, signal: this.#context.signal });
  }

  #variable = (name: string): string => this.#context.scm.env[name] ?? '';
}
