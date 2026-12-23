/** `repocreds.RepoCredsService`: credentials for all repositories whose URLs start in the same way. */
import type { RepoCreds, RepoCredsList } from '../api/types.ts';
import { isArgoError } from '../errors.ts';
import type { messages, RepoCredsService, ServerCall, ServerExtra } from '../rpc/index.ts';
import { causeText, type Repositories, StatusError } from '../settings/index.ts';
import type { ServerContext } from './context.ts';
import { isSameSpec, specIsDifferent } from './spec-difference.ts';

type Context = Pick<ServerContext, 'access' | 'database'>;

/** Credentials for reading or for writing. */
interface Kind {
  readonly resource: 'repositories' | 'write-repositories';
  readonly store: Repositories;
}

/** Implements the service. */
export class RepoCredsServer implements RepoCredsService<ServerExtra> {
  readonly #access: Context['access'];
  readonly #reading: Kind;
  readonly #writing: Kind;

  constructor({ access, database }: Context) {
    this.#access = access;
    this.#reading = { resource: 'repositories', store: database.repositories };
    this.#writing = { resource: 'write-repositories', store: database.writeRepositories };
  }

  async listRepositoryCredentials(_: messages.RepoCredsQuery, call: ServerCall): Promise<RepoCredsList> {
    return this.#list(this.#reading, call);
  }

  async listWriteRepositoryCredentials(_: messages.RepoCredsQuery, call: ServerCall): Promise<RepoCredsList> {
    const { items } = this.#list(this.#writing, call);
    return { metadata: {}, items };
  }

  #list({ resource, store }: Kind, call: ServerCall): RepoCredsList {
    const items = store
      .listCredentials()
      .filter((url) => this.#access.allows(call, resource, 'get', url))
      .flatMap((url): RepoCreds[] => {
        const credentials = store.getCredentials(url);
        if (credentials === undefined) return [];
        // The original only looks for passwords among the credentials for writing.
        if (resource === 'write-repositories' && !credentials.password) return [];
        const { username, type, enableOCI } = credentials;
        return [
          {
            url,
            ...(username && { username }),
            ...(type && { type }),
            ...(enableOCI && { enableOCI }),
          },
        ];
      });
    return { metadata: {}, items };
  }

  createRepositoryCredentials(
    request: messages.RepoCredsCreateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    return this.#create(this.#reading, request, call);
  }

  createWriteRepositoryCredentials(
    request: messages.RepoCredsCreateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    return this.#create(this.#writing, request, call);
  }

  async #create(
    kind: Kind,
    { creds, upsert = false }: messages.RepoCredsCreateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    const { resource, store } = kind;
    if (creds === undefined) throw missingPayload();
    this.#access.require(call, resource, 'create', creds.url);
    if (creds.url === '') throw new StatusError('InvalidArgument', 'must specify URL');
    try {
      await store.createCredentials(creds, call.signal);
    } catch (error) {
      if (!isArgoError(error, 'ALREADY_EXISTS')) throw error;
      const existing = existingCredentials(store, creds.url);
      if (existing === undefined || !isSameSpec('v1alpha1.RepoCreds', existing, creds)) {
        if (upsert) return this.#update(kind, { creds }, call);
        throw specIsDifferent('repository credentials', 'v1alpha1.RepoCreds', existing ?? {}, creds);
      }
    }
    return { url: creds.url };
  }

  updateRepositoryCredentials(
    request: messages.RepoCredsUpdateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    return this.#update(this.#reading, request, call);
  }

  updateWriteRepositoryCredentials(
    request: messages.RepoCredsUpdateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    return this.#update(this.#writing, request, call);
  }

  async #update(
    { resource, store }: Kind,
    { creds }: messages.RepoCredsUpdateRequest,
    call: ServerCall,
  ): Promise<RepoCreds> {
    if (creds === undefined) throw missingPayload();
    this.#access.require(call, resource, 'update', creds.url);
    await store.updateCredentials(creds, call.signal);
    return { url: creds.url };
  }

  deleteRepositoryCredentials(
    request: messages.RepoCredsDeleteRequest,
    call: ServerCall,
  ): Promise<messages.RepoCredsResponse> {
    return this.#delete(this.#reading, request, call);
  }

  deleteWriteRepositoryCredentials(
    request: messages.RepoCredsDeleteRequest,
    call: ServerCall,
  ): Promise<messages.RepoCredsResponse> {
    return this.#delete(this.#writing, request, call);
  }

  async #delete(
    { resource, store }: Kind,
    { url = '' }: messages.RepoCredsDeleteRequest,
    call: ServerCall,
  ): Promise<messages.RepoCredsResponse> {
    this.#access.require(call, resource, 'delete', url);
    await store.deleteCredentials(url, call.signal);
    return {};
  }
}

const missingPayload = (): StatusError => new StatusError('InvalidArgument', 'missing payload in request');

function existingCredentials(store: Repositories, url: string): RepoCreds | undefined {
  try {
    return store.getCredentials(url);
  } catch (error) {
    throw new StatusError(
      'Internal',
      `unable to check existing repository credentials details: ${causeText(error)}`,
    );
  }
}
