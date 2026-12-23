/** Events of Kubernetes for an application or one of its resources. */
import type { Application } from '../../api/types.ts';
import type { Event, EventList } from '../../rpc/messages.ts';
import { api } from '../browser.tsx';
import { useLoaded } from '../hooks.tsx';
import type { Query } from '../lib/request.ts';
import { path } from '../lib/request.ts';
import type { Resource } from '../lib/resource-tree.ts';
import { parseTime } from '../lib/time.ts';
import { Button, RelativeTime } from '../parts/controls.tsx';
import { Await, Empty } from '../parts/feedback.tsx';
import { SeverityMark } from '../parts/status.tsx';

const timeOf = ({ lastTimestamp, eventTime, firstTimestamp }: Event): string | undefined =>
  [lastTimestamp, eventTime, firstTimestamp].find((time) => parseTime(time) !== undefined) ?? undefined;

/** Loads events and shows the latest first. */
export function EventsView({ url, query, version }: { url: string; query: Query; version: string }) {
  const loaded = useLoaded(
    (signal) => api.get<EventList>(url, { query, signal }),
    [version],
    url + JSON.stringify(query),
  );
  return (
    <div class="stack">
      <p class="events-tools">
        <Button icon="refresh" isBusy={loaded.isLoading && loaded.data !== undefined} onClick={loaded.reload}>
          Reload
        </Button>
      </p>
      <Await loaded={loaded} what="the events">
        {({ items }) =>
          items && items.length > 0 ? (
            <EventTable events={items} />
          ) : (
            <Empty icon="clock" title="No events">
              Kubernetes keeps events for about an hour.
            </Empty>
          )
        }
      </Await>
    </div>
  );
}

function EventTable({ events }: { events: readonly Event[] }) {
  const sorted = [...events].sort((a, b) => (parseTime(timeOf(b)) ?? 0) - (parseTime(timeOf(a)) ?? 0));
  return (
    <ul class="events">
      {sorted.map((event) => (
        <li key={event.metadata.uid ?? event.metadata.name}>
          <SeverityMark severity={event.type === 'Warning' ? 'warning' : 'info'} />
          <div>
            <p class="inline">
              <strong>{event.reason}</strong>
              {event.type === 'Warning' && <span class="hidden">Warning</span>}
              <span class="muted">
                <RelativeTime time={timeOf(event)} />
                {(event.count ?? 1) > 1 && `, ${event.count} times`}
              </span>
            </p>
            <p class="long-text">{event.message}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The events of an application itself. */
export function ApplicationEvents({ application }: { application: Application }) {
  const { name = '', namespace } = application.metadata;
  const { health, sync, operationState } = application.status ?? {};
  return (
    <EventsView
      url={path`/v1/applications/${name}/events`}
      query={{ appNamespace: namespace }}
      version={[health?.status, sync?.status, operationState?.phase, operationState?.startedAt].join(' ')}
    />
  );
}

/** The events of one resource. */
export function ResourceEvents({ application, resource }: { application: Application; resource: Resource }) {
  const { name = '', namespace } = application.metadata;
  return (
    <EventsView
      url={path`/v1/applications/${name}/events`}
      query={{
        appNamespace: namespace,
        resourceUID: resource.uid ?? '',
        resourceNamespace: resource.namespace,
        resourceName: resource.name,
      }}
      version={resource.uid ?? ''}
    />
  );
}
