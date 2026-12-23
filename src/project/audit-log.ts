/** Records what happens to applications and projects as Kubernetes events and in the log. */
import type { Application, ApplicationSet, AppProject, ResourceNode } from '../api/types.ts';
import { errorMessage } from '../errors.ts';
import { type GroupVersionKind, type KubernetesObject, toApiVersion } from '../kube/types.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Reasons of events, as they can be listed in `ARGOCD_ENABLE_K8S_EVENT`. */
export type EventReason =
  | 'StatusRefreshed'
  | 'ResourceCreated'
  | 'ResourceUpdated'
  | 'ResourceDeleted'
  | 'ResourceActionRan'
  | 'OperationStarted'
  | 'OperationCompleted';

/** One event. */
export interface AuditEvent {
  type: 'Normal' | 'Warning';
  reason: EventReason;
  message: string;
  /** Who caused it. */
  user?: string;
  /** Labels of the event; only events about applications can have some. */
  labels?: Readonly<Record<string, string>>;
}

/** Options of {@link AuditLogger}. */
export interface AuditLoggerOptions {
  /** Namespace of Argo CD, for events about objects that are not Argo CD's own. */
  namespace: string;
  /** Name of the reporting program, such as `argocd-server`. */
  component: string;
  /** Reasons to record; `all` (the default) and `none` stand for themselves. */
  enabledReasons?: readonly string[];
  /** Creates an `Event` in the namespace of its metadata. */
  createEvent: (event: KubernetesObject) => Promise<unknown>;
  logger?: Logger;
  now?: () => Date;
}

/** The object an event is about. */
interface Subject {
  name: string;
  namespace: string;
  resourceVersion: string;
  uid: string;
}

const argoKind = (kind: string): GroupVersionKind => ({ group: 'argoproj.io', version: 'v1alpha1', kind });
const APPLICATION = argoKind('Application');
const APPLICATION_SET = argoKind('ApplicationSet');
const PROJECT = argoKind('AppProject');

const subjectOf = ({ metadata }: Application | ApplicationSet | AppProject): Subject => ({
  name: metadata.name ?? '',
  namespace: metadata.namespace ?? '',
  resourceVersion: metadata.resourceVersion ?? '',
  uid: metadata.uid ?? '',
});

/** `all` and `none` win over what follows them in the list. */
function enabledSet(reasons: readonly string[]): ReadonlySet<string> {
  const keyword = reasons.find((reason) => reason === 'all' || reason === 'none');
  if (keyword === undefined) return new Set(reasons);
  return new Set(keyword === 'all' ? ['all'] : []);
}

const LOG_FIELDS: Readonly<Record<string, string>> = { Application: 'application', AppProject: 'project' };
const OWN_KINDS = new Set(['Application', 'AppProject', 'ApplicationSet']);

/** Writes events. Failures are logged and never reach the caller. */
export class AuditLogger {
  readonly #options: AuditLoggerOptions;
  readonly #enabled: ReadonlySet<string>;
  readonly #logger: Logger;
  #lastNanoseconds = 0n;

  constructor(options: AuditLoggerOptions) {
    this.#options = options;
    this.#enabled = enabledSet(options.enabledReasons ?? ['all']);
    this.#logger = options.logger ?? silentLogger;
  }

  /** Records an event about an application. */
  logAppEvent(app: Application, event: AuditEvent): Promise<void> {
    const { server = '', namespace = '' } = app.spec.destination;
    const details = { 'dest-server': server, 'dest-namespace': namespace };
    return this.#log(subjectOf(app), APPLICATION, event, details);
  }

  /** Records an event about an application set. */
  logAppSetEvent(appSet: ApplicationSet, event: AuditEvent): Promise<void> {
    return this.#log(subjectOf(appSet), APPLICATION_SET, event, {});
  }

  /** Records an event about a project. The original does not store who caused it. */
  logAppProjEvent(project: AppProject, { user: _user, ...event }: AuditEvent): Promise<void> {
    return this.#log(subjectOf(project), PROJECT, event, {});
  }

  /** Records an event about a resource of an application. */
  logResourceEvent(resource: ResourceNode, event: AuditEvent): Promise<void> {
    const { group = '', version = '', kind = '', name = '', namespace = '', uid = '' } = resource;
    // The original reports the API version of the resource as its resource version.
    const subject = { name, namespace, resourceVersion: version, uid };
    return this.#log(subject, { group, version, kind }, event, {});
  }

  /** A new number for each event, so that names do not repeat within one clock tick. */
  #uniqueNanoseconds(now: Date): bigint {
    const nanoseconds = BigInt(now.getTime()) * 1_000_000n;
    this.#lastNanoseconds = nanoseconds > this.#lastNanoseconds ? nanoseconds : this.#lastNanoseconds + 1n;
    return this.#lastNanoseconds;
  }

  async #log(
    subject: Subject,
    gvk: GroupVersionKind,
    event: AuditEvent,
    details: Record<string, string>,
  ): Promise<void> {
    if (!this.#enabled.has('all') && !this.#enabled.has(event.reason)) return;
    const { type, reason, message, user, labels } = event;
    const annotations = { ...details, ...(user && { user }) };
    const logger = this.#logger.with({
      type,
      reason,
      ...annotations,
      [LOG_FIELDS[gvk.kind] ?? 'name']: subject.name,
    });
    logger.info(message);

    const isOwn = OWN_KINDS.has(gvk.kind);
    const allAnnotations = isOwn ? annotations : { ...annotations, 'resource-namespace': subject.namespace };
    const now = this.#options.now?.() ?? new Date();
    const timestamp = now.toISOString().replace(/\.\d+Z$/, 'Z');
    const object = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {
        name: `${subject.name}.${this.#uniqueNanoseconds(now).toString(16)}`,
        namespace: isOwn ? subject.namespace : this.#options.namespace,
        ...(labels && Object.keys(labels).length > 0 && { labels }),
        ...(Object.keys(allAnnotations).length > 0 && { annotations: allAnnotations }),
      },
      involvedObject: {
        kind: gvk.kind,
        namespace: subject.namespace,
        name: subject.name,
        uid: subject.uid,
        apiVersion: toApiVersion(gvk.group, gvk.version),
        resourceVersion: subject.resourceVersion,
      },
      reason,
      message,
      source: { component: this.#options.component },
      firstTimestamp: timestamp,
      lastTimestamp: timestamp,
      count: 1,
      type,
    };
    try {
      await this.#options.createEvent(object);
    } catch (error) {
      logger.error(`Unable to create audit event: ${errorMessage(error)}`);
    }
  }
}
