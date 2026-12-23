/** The kinds of objects that the API server reads and writes in the cluster of Argo CD. */
import type { ResourceType } from '../cluster/client.ts';

const argoType = (name: string): ResourceType => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  namespaced: true,
});
const coreType = (name: string): ResourceType => ({ group: '', version: 'v1', name, namespaced: true });

/** `Application`. */
export const APPLICATIONS = argoType('applications');
/** `ApplicationSet`. */
export const APPLICATION_SETS = argoType('applicationsets');
/** `AppProject`. */
export const PROJECTS = argoType('appprojects');
/** `ConfigMap`. */
export const CONFIG_MAPS = coreType('configmaps');
/** `Event`. */
export const EVENTS = coreType('events');
/** `Secret`. */
export const SECRETS = coreType('secrets');
/** `ServiceAccount`. */
export const SERVICE_ACCOUNTS = coreType('serviceaccounts');
