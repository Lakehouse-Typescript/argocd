/** Names of applications with their namespaces, and the rules of Kubernetes for names. */

/** A name together with its namespace. */
export interface NamespacedName {
  name: string;
  namespace: string;
}

function splitName(text: string, defaultNamespace: string, separator: string): NamespacedName {
  const index = text.indexOf(separator);
  if (index === -1) return { name: text, namespace: defaultNamespace };
  return { name: text.slice(index + 1), namespace: text.slice(0, index) };
}

/** Splits `namespace/name`, the way users write the name of an application in another namespace. */
export const parseQualifiedName = (text: string, defaultNamespace: string): NamespacedName =>
  splitName(text, defaultNamespace, '/');

/** Splits `namespace_name`, the form of application names in tracking labels and annotations. */
export const parseInstanceName = (text: string, defaultNamespace: string): NamespacedName =>
  splitName(text, defaultNamespace, '_');

/** The name of an application in tracking labels: with its namespace unless that is the default one. */
export const appInstanceName = (name: string, namespace: string, defaultNamespace: string): string =>
  namespace === '' || namespace === defaultNamespace ? name : `${namespace}_${name}`;

/** Turns `namespace/name` into the name used in tracking labels. */
export function instanceNameFromQualified(text: string, defaultNamespace: string): string {
  const { name, namespace } = parseQualifiedName(text, defaultNamespace);
  return appInstanceName(name, namespace, defaultNamespace);
}

/** The object of RBAC rules about an application: `project/name` or `project/namespace/name`. */
export const rbacName = (
  defaultNamespace: string,
  project: string,
  namespace: string,
  name: string,
): string =>
  defaultNamespace !== '' && namespace !== '' && namespace !== defaultNamespace
    ? `${project}/${namespace}/${name}`
    : `${project}/${name}`;

const LABEL = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;

/** True for a DNS-1123 label, the rule for names of namespaces and containers. */
export const isDnsLabel = (name: string): boolean => name.length <= 63 && LABEL.test(name);

/** True for a DNS-1123 subdomain, the rule for names of applications and projects. */
export const isDnsSubdomain = (name: string): boolean =>
  name.length <= 253 && name.split('.').every((part) => LABEL.test(part));
