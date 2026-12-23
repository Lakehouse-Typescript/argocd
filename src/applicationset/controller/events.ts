/** Kubernetes events about ApplicationSets. */
import type { ApplicationSet } from '../../api/types.ts';
import { hasReason } from '../../cluster/api-error.ts';
import { errorMessage } from '../../errors.ts';
import type { Logger } from '../../log.ts';
import { formatTimestamp } from '../../settings/time.ts';
import { RESOURCES } from '../kubernetes.ts';
import type { KubernetesApi } from '../ports.ts';
import { API_VERSION } from './objects.ts';

const COMPONENT = 'applicationset-controller';

/** Events of one ApplicationSet that may be written at once; after that there is one more every five minutes. */
const BURST = 25;
const REFILL_MS = 300_000;

/** From this number of different messages on, events with the same reason become one. */
const MAX_MESSAGES = 10;
const FORGET_AFTER_MS = 600_000;

/** Objects to remember. */
const MAX_ENTRIES = 4096;

/** Tells users what the controller has done. */
export interface EventRecorder {
  record(appSet: ApplicationSet, reason: string, message: string): void;
}

interface CountedEvent {
  name: string;
  /** How often it has happened, including the times that were not written. */
  count: number;
  firstTimestamp: string;
}

/** Remembers the entries that were used last. */
class RecentMap<T> {
  readonly #entries = new Map<string, T>();

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (entry !== undefined) this.set(key, entry);
    return entry;
  }

  set(key: string, entry: T): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    if (this.#entries.size <= MAX_ENTRIES) return;
    for (const oldest of this.#entries.keys()) {
      this.#entries.delete(oldest);
      return;
    }
  }
}

/** Writes events to the cluster like the event recorder of Kubernetes: many similar ones become one with a count. */
export class ClusterEvents implements EventRecorder {
  readonly #kube: Pick<KubernetesApi, 'create' | 'patch'>;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #tokens = new RecentMap<{ count: number; time: number }>();
  readonly #messages = new RecentMap<{ messages: Set<string>; time: number }>();
  readonly #counted = new RecentMap<CountedEvent>();
  /** Events are written one after the other, because later ones may count up earlier ones. */
  #work: Promise<void> = Promise.resolve();
  readonly #abort = new AbortController();
  #counter = 0;

  constructor(kube: Pick<KubernetesApi, 'create' | 'patch'>, logger: Logger, now: () => number = Date.now) {
    this.#kube = kube;
    this.#logger = logger;
    this.#now = now;
  }

  record(appSet: ApplicationSet, reason: string, message: string): void {
    const { namespace = '', name = '', uid = '' } = appSet.metadata;
    const subject = `${namespace}/${name}/${uid}`;
    const now = this.#now();
    const group = this.#combine(`${subject}/${reason}`, message, now);
    const event = this.#count(group.key, name, now);
    if (!this.#isAllowed(subject, now)) return;
    this.#work = this.#work
      .then(() => this.#write(appSet, reason, group.message, event, now))
      .catch((error: unknown) => {
        if (!this.#abort.signal.aborted)
          this.#logger.error(`Unable to write event: ${errorMessage(error)}`, { applicationset: subject });
      });
  }

  /** Waits for the events that are being written. */
  async close(): Promise<void> {
    const timer = setTimeout(() => this.#abort.abort(), 5000);
    await this.#work;
    clearTimeout(timer);
  }

  #combine(key: string, message: string, now: number): { key: string; message: string } {
    let known = this.#messages.get(key);
    if (!known || now - known.time > FORGET_AFTER_MS) known = { messages: new Set(), time: now };
    known.messages.add(message);
    known.time = now;
    this.#messages.set(key, known);
    if (known.messages.size < MAX_MESSAGES) return { key: `${key}/${message}`, message };
    for (const first of known.messages) {
      known.messages.delete(first);
      break;
    }
    return { key, message: `(combined from similar events): ${message}` };
  }

  #isAllowed(key: string, now: number): boolean {
    const known = this.#tokens.get(key) ?? { count: BURST, time: now };
    const count = Math.min(BURST, known.count + (now - known.time) / REFILL_MS);
    this.#tokens.set(key, { count: count >= 1 ? count - 1 : count, time: now });
    return count >= 1;
  }

  #count(key: string, name: string, now: number): CountedEvent {
    const known = this.#counted.get(key);
    const event = {
      name: known?.name ?? `${name}.${this.#uniqueNumber(now).toString(16)}`,
      count: (known?.count ?? 0) + 1,
      firstTimestamp: known?.firstTimestamp ?? formatTimestamp(new Date(now)),
    };
    this.#counted.set(key, event);
    return event;
  }

  async #write(
    { metadata }: ApplicationSet,
    reason: string,
    message: string,
    event: CountedEvent,
    now: number,
  ): Promise<void> {
    const { namespace = '', name = '', uid = '', resourceVersion = '' } = metadata;
    const lastTimestamp = formatTimestamp(new Date(now));
    const { signal } = this.#abort;
    if (event.count > 1) {
      const patch = { count: event.count, lastTimestamp, message };
      try {
        await this.#kube.patch(RESOURCES.Event, event.name, 'merge', patch, { namespace, signal });
        return;
      } catch (error) {
        // The cluster only keeps events for an hour or so.
        if (!hasReason(error, 'NotFound')) throw error;
      }
    }
    const subject = {
      kind: 'ApplicationSet',
      namespace,
      name,
      uid,
      apiVersion: API_VERSION,
      resourceVersion,
    };
    const object = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: { name: event.name, namespace },
      involvedObject: subject,
      reason,
      message,
      source: { component: COMPONENT },
      reportingComponent: COMPONENT,
      firstTimestamp: event.firstTimestamp,
      lastTimestamp,
      count: event.count,
      type: 'Normal',
    };
    await this.#kube.create(RESOURCES.Event, object, { namespace, signal });
  }

  /** Nanoseconds since 1970, with a counter because several events may have the same millisecond. */
  #uniqueNumber(now: number): bigint {
    this.#counter = (this.#counter + 1) % 1_000_000;
    return BigInt(now) * 1_000_000n + BigInt(this.#counter);
  }
}
