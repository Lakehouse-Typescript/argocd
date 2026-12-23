/** What the parts of the application service share. */

import type { Application } from '../../api/types.ts';
import { ArgoError } from '../../errors.ts';
import { parseJson } from '../../json/index.ts';
import type { KubernetesObject } from '../../kube/types.ts';
import { messageType, type ServerCall, toJson } from '../../rpc/index.ts';
import { wrapCause } from '../../settings/index.ts';
import type { ServerContext } from '../context.ts';
import type { Broadcaster } from './broadcaster.ts';
import type { ApplicationFinder } from './finder.ts';
import type { ApplicationObjects } from './objects.ts';
import type { ApplicationStates } from './state.ts';

/** The parts of the server that the application service works with. */
export type ApplicationContext = Pick<
  ServerContext,
  | 'access'
  | 'appState'
  | 'applicationNamespaces'
  | 'applications'
  | 'audit'
  | 'clusters'
  | 'database'
  | 'kube'
  | 'logger'
  | 'namespace'
  | 'now'
  | 'projectContext'
  | 'projectLocks'
  | 'repoService'
  | 'settings'
>;

/** Who asks, and until when they wait for the answer. A `ServerCall` fits. */
export type User = Pick<ServerCall, 'claims' | 'signal'>;

/** What the methods of the service work with. */
export interface Parts {
  readonly context: ApplicationContext;
  readonly objects: ApplicationObjects;
  readonly finder: ApplicationFinder;
  readonly states: ApplicationStates;
  readonly changes: Broadcaster<Application>;
}

/** Does a part of the work and puts `context: ` before the message of its error. */
export async function step<T>(context: string, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw wrapCause(context, error);
  }
}

/** An error about a request for which the original has no gRPC status of its own. */
export const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** The object with all the fields that Go writes, even empty ones: patches, scripts and Kubernetes may need them. */
export const asGoWrites = (type: string, object: object): KubernetesObject =>
  parseJson(toJson(messageType(type), object)) as KubernetesObject;
