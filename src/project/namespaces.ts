/** The namespaces in which Argo CD looks for applications. */
import { ArgoError } from '../errors.ts';
import { matchInList } from '../glob/index.ts';

/** True for the namespace of Argo CD itself and for those that `--application-namespaces` allows. */
export const isNamespaceEnabled = (
  namespace: string,
  serverNamespace: string,
  enabledNamespaces: readonly string[],
): boolean => namespace === serverNamespace || matchInList(enabledNamespaces, namespace, 'regexp');

/** The error for requests about applications in a namespace that is not enabled. */
export const namespaceNotPermittedError = (namespace: string): ArgoError =>
  new ArgoError('PERMISSION_DENIED', `namespace '${namespace}' is not permitted`);
