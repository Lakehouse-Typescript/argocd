/** Who gets the notifications of a trigger. */
import { compareStrings, stringifyJson } from '../json/index.ts';
import { parseSelector, type Selector } from '../kube/selector.ts';
import { decodeJson, list, type Shape, struct, text } from '../settings/go-decode.ts';
import type { Destination } from './services/service.ts';

/** Destinations by the name of the trigger. */
export class Destinations {
  readonly #byTrigger = new Map<string, Map<string, Destination>>();

  /** Adds a destination unless the trigger has it already. */
  add(trigger: string, { service, recipient }: Destination): void {
    const known = this.#byTrigger.get(trigger) ?? new Map<string, Destination>();
    this.#byTrigger.set(trigger, known);
    const key = JSON.stringify([service, recipient]);
    if (!known.has(key)) known.set(key, { service, recipient });
  }

  /** The triggers in the order of their names, each with at least one destination. */
  *[Symbol.iterator](): Generator<[trigger: string, destinations: Destination[]]> {
    const triggers = [...this.#byTrigger].sort(([a], [b]) => compareStrings(a, b));
    for (const [trigger, destinations] of triggers) yield [trigger, [...destinations.values()]];
  }
}

/** Reads a recipient such as `slack:my-channel`. What follows a second colon is ignored. */
export function parseDestination(text: string): Destination {
  const [service = '', recipient = ''] = text.split(':');
  return { service, recipient };
}

/** Recipients that do not have to subscribe. */
export interface GlobalSubscription {
  /** For example `slack:my-channel`. */
  recipients: readonly string[];
  /** Triggers, or none for the default ones. */
  triggers: readonly string[];
  /** Selects the applications by their labels. */
  selector: Selector;
}

const rawSubscription = struct('subscriptions.rawSubscription', {
  recipients: list(text),
  triggers: list(text),
  selector: text,
});

/** A subscription in the settings. */
export const globalSubscription: Shape<GlobalSubscription> = {
  type: 'subscriptions.DefaultSubscription',
  zero: { recipients: [], triggers: [], selector: parseSelector('') },
  read(value) {
    // The type decodes itself, so that errors do not have the path to it.
    const raw = decodeJson(stringifyJson(value), rawSubscription) ?? {};
    const { recipients = [], triggers = [], selector = '' } = raw;
    return { recipients, triggers, selector: parseSelector(selector) };
  },
};

/** The destinations of the subscriptions in the settings for an application with the given labels. */
export function addGlobalDestinations(
  destinations: Destinations,
  subscriptions: readonly GlobalSubscription[],
  defaultTriggers: readonly string[],
  labels: Readonly<Record<string, string>>,
): void {
  for (const { triggers, recipients, selector } of subscriptions) {
    if (!selector.matches(labels)) continue;
    for (const trigger of triggers.length > 0 ? triggers : defaultTriggers) {
      for (const recipient of recipients) destinations.add(trigger, parseDestination(recipient));
    }
  }
}
