/** A cluster that gives out tokens for service accounts. */
import type { FakeApiServer } from '../../cluster/support/fake-api-server.ts';

/** Makes every secret of the cluster one with a token, as the token controller of Kubernetes does. */
export function withServiceAccountTokens(api: FakeApiServer): void {
  api.requireNamespaces = false;
  api.intercept = ({ method, path }) => {
    const [, namespace, name] = /namespaces\/([^/]+)\/secrets\/([^/]+)$/.exec(path) ?? [];
    if (method !== 'GET' || name === undefined) return undefined;
    const metadata = { name, namespace };
    return { status: 200, body: { apiVersion: 'v1', kind: 'Secret', metadata, data: { token: 'dG9rZW4=' } } };
  };
}
