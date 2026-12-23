/** Kubernetes events in the form in which the API returns them. */
import type { ListMeta } from '../api/types.ts';
import type { KubernetesList } from '../cluster/client.ts';
import { withoutEmpty } from '../json/index.ts';
import type { KubernetesObject } from '../kube/types.ts';
import type { messages } from '../rpc/index.ts';

/** Turns events that were read from Kubernetes into the answer for a client. */
export function toEventList(list: KubernetesList): messages.EventList {
  return { metadata: listMetadata(list), items: list.items.map(toEvent) };
}

/** The metadata of a list that was read from Kubernetes. */
export const listMetadata = ({
  resourceVersion,
  continue: token,
  remainingItemCount,
}: KubernetesList): ListMeta => withoutEmpty({ resourceVersion, continue: token, remainingItemCount });

function toEvent(object: KubernetesObject): messages.Event {
  const event = object as Partial<messages.Event> as messages.Event;
  const { series } = event;
  // Newer events have in other fields when and how often something happened. Fills in the old ones, as kubectl does.
  const observed = seconds(event.eventTime);
  const lastObserved = seconds(series?.lastObservedTime);
  // Times that are not set are `null`, although the types do not say so.
  const lastTimestamp = lastObserved || event.lastTimestamp || observed;
  return {
    ...event,
    count: series ? (series.count ?? 0) : event.count || (observed ? 1 : 0),
    ...(!event.firstTimestamp && observed && { firstTimestamp: observed }),
    ...(lastTimestamp && { lastTimestamp }),
  };
}

/** A time without fractions of a second; empty when there is none. */
const seconds = (time: string | null | undefined): string => time?.replace(/\.\d+/, '') ?? '';
