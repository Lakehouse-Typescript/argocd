/** `gpgkey.GPGKeyService`: public keys that sign commits. */
import type { GnuPGPublicKey, GnuPGPublicKeyList } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { toKeyId } from '../git/gpg.ts';
import type { GPGKeyService, messages, ServerCall, ServerExtra } from '../rpc/index.ts';
import { StatusError } from '../settings/index.ts';
import type { ServerContext } from './context.ts';

type Context = Pick<ServerContext, 'access' | 'database'>;

/** Implements the service. */
export class GpgKeyServer implements GPGKeyService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  async list(_query: messages.GnuPGPublicKeyQuery, call: ServerCall): Promise<GnuPGPublicKeyList> {
    const { access, database } = this.#context;
    access.require(call, 'gpgkeys', 'get', '');
    const keys = await database.gpgKeys.list();
    return { metadata: {}, items: [...keys.values()].map((key) => ({ ...key, keyData: '' })) };
  }

  async get({ keyID = '' }: messages.GnuPGPublicKeyQuery, call: ServerCall): Promise<GnuPGPublicKey> {
    const { access, database } = this.#context;
    access.require(call, 'gpgkeys', 'get', '');
    const id = toKeyId(keyID);
    const key = (await database.gpgKeys.list()).get(id);
    if (key === undefined) throw new ArgoError('NOT_FOUND', `no such key: ${id}`);
    return key;
  }

  async create(
    { publickey }: messages.GnuPGPublicKeyCreateRequest,
    call: ServerCall,
  ): Promise<messages.GnuPGPublicKeyCreateResponse> {
    const { access, database } = this.#context;
    access.require(call, 'gpgkeys', 'create', '');
    if (publickey === undefined) throw new StatusError('InvalidArgument', 'missing payload in request');
    const { keyData = '' } = publickey;
    if (keyData.trim() === '') throw new ArgoError('INVALID_ARGUMENT', 'submitted key data is empty');
    const { added, skipped } = await database.gpgKeys.add(keyData, call.signal);
    return { created: { metadata: {}, items: [...added.values()] }, skipped };
  }

  async delete(
    { keyID = '' }: messages.GnuPGPublicKeyQuery,
    call: ServerCall,
  ): Promise<messages.GnuPGPublicKeyResponse> {
    const { access, database } = this.#context;
    access.require(call, 'gpgkeys', 'delete', '');
    await database.gpgKeys.delete(keyID, call.signal);
    return {};
  }
}
