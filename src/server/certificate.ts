/** `certificate.CertificateService`: TLS certificates and SSH host keys of repositories. */
import type { RepositoryCertificateList } from '../api/types.ts';
import type { CertificateService, messages, ServerCall, ServerExtra } from '../rpc/index.ts';
import type { ServerContext } from './context.ts';

type Context = Pick<ServerContext, 'access' | 'database'>;

/** Implements the service. */
export class CertificateServer implements CertificateService<ServerExtra> {
  readonly #context: Context;

  constructor(context: Context) {
    this.#context = context;
  }

  async listCertificates(
    query: messages.RepositoryCertificateQuery,
    call: ServerCall,
  ): Promise<RepositoryCertificateList> {
    const { access, database } = this.#context;
    access.require(call, 'certificates', 'get', '');
    return { metadata: {}, items: database.certificates.list(query) };
  }

  async createCertificate(
    { certificates, upsert = false }: messages.RepositoryCertificateCreateRequest,
    call: ServerCall,
  ): Promise<RepositoryCertificateList> {
    const { access, database } = this.#context;
    access.require(call, 'certificates', 'create', '');
    const items = await database.certificates.create(certificates?.items ?? [], upsert, call.signal);
    return { metadata: {}, items };
  }

  async deleteCertificate(
    query: messages.RepositoryCertificateQuery,
    call: ServerCall,
  ): Promise<RepositoryCertificateList> {
    const { access, database } = this.#context;
    access.require(call, 'certificates', 'delete', '');
    return { metadata: {}, items: await database.certificates.remove(query, call.signal) };
  }
}
