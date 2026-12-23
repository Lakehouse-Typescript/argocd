/** Remembers in an annotation of the application which notifications were sent. */
import { compareStrings } from '../json/index.ts';
import { decodeJson, integer, mapOf } from '../settings/go-decode.ts';
import { NOTIFIED_ANNOTATION } from './annotations.ts';
import { goInt64, goMap } from './go-types.ts';
import type { Destination } from './services/service.ts';
import type { ConditionResult } from './triggers.ts';

const MAX_ENTRIES = 100;

/** The notifications that were sent for one application, with the time of each. */
export class NotificationsState {
  readonly #sentAt: Map<string, number>;

  /** Reads the annotation. One that is not valid counts as empty. */
  constructor(annotations: Readonly<Record<string, string>>) {
    this.#sentAt = readEntries(annotations[NOTIFIED_ANNOTATION] ?? '');
  }

  /**
   * Records whether the notification about a condition was sent, and returns true when that is new. A notification
   * with `oncePer` stays recorded when its condition is no longer true. `namespace` is that of the settings when they
   * belong to users.
   */
  set(
    namespace: string | undefined,
    trigger: string,
    result: ConditionResult,
    destination: Destination,
    isSent: boolean,
    now: number,
  ): boolean {
    const key = entryKey(namespace, trigger, result, destination);
    if (this.#sentAt.has(key) === isSent) return false;
    if (isSent) this.#sentAt.set(key, Math.floor(now / 1000));
    else if (result.oncePer === '') this.#sentAt.delete(key);
    else return false;
    return true;
  }

  /** A copy of the annotations with this state. Without entries there is no annotation. */
  addTo(annotations: Readonly<Record<string, string>>): Record<string, string> {
    const { [NOTIFIED_ANNOTATION]: _previous, ...others } = annotations;
    if (this.#sentAt.size === 0) return others;
    const entries = [...this.#sentAt].sort(
      ([a, first], [b, second]) => first - second || compareStrings(a, b),
    );
    return { ...others, [NOTIFIED_ANNOTATION]: goMap(goInt64).write(new Map(entries.slice(-MAX_ENTRIES))) };
  }
}

function readEntries(json: string): Map<string, number> {
  if (json === '') return new Map();
  try {
    return new Map(decodeJson(json, mapOf(integer)));
  } catch {
    return new Map();
  }
}

function entryKey(
  namespace: string | undefined,
  trigger: string,
  { key, oncePer }: ConditionResult,
  { service, recipient }: Destination,
): string {
  const parts = [trigger, key, service, recipient];
  if (namespace !== undefined) parts.unshift(namespace);
  if (oncePer !== '') parts.unshift(oncePer);
  return parts.join(':');
}
