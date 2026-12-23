/** The applications and sets that the person may see. The last known list is shown until a new one has arrived. */
import { useEffect, useRef } from 'preact/hooks';
import type {
  Application,
  ApplicationList,
  ApplicationSet,
  ApplicationSetList,
  ApplicationSetWatchEvent,
  ApplicationWatchEvent,
} from '../api/types.ts';
import { api } from './browser.tsx';
import { useFollowed, useStore } from './hooks.tsx';
import type { keyOf } from './lib/application.ts';
import type { Query } from './lib/request.ts';
import { Store } from './lib/store.ts';
import { applyChanges, byKey, type Change } from './lib/watch.ts';

type Named = Parameters<typeof keyOf>[0];

/** What is known so far. */
export interface Listed<T> {
  readonly items: ReadonlyMap<string, T>;
  /** False until the first list has arrived. */
  readonly isLoaded: boolean;
}

type ListMessage<T> = { readonly list: readonly T[] | null } | { readonly change: Change<T> };

/** Events that arrive within this time are shown together: thousands of applications may change at once. */
const BATCH_TIME = 150;

function useListed<T extends Named>(
  store: Store<Listed<T>>,
  open: (signal: AbortSignal) => AsyncIterable<ListMessage<T>>,
): Listed<T> & { error: unknown } {
  const pending = useRef<Change<T>[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = (): void => {
    timer.current = undefined;
    const changes = pending.current;
    pending.current = [];
    store.update(({ items }) => ({ items: applyChanges(items, changes), isLoaded: true }));
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const error = useFollowed(
    open,
    (message: ListMessage<T>) => {
      if ('list' in message) {
        pending.current = [];
        store.set({ items: byKey(message.list), isLoaded: true });
        return;
      }
      pending.current.push(message.change);
      timer.current ??= setTimeout(flush, BATCH_TIME);
    },
    [],
  );
  return { ...useStore(store), error };
}

// Whole applications contain every resource; a list of thousands of them would be many megabytes.
const FIELDS = [
  'metadata.name',
  'metadata.namespace',
  'metadata.annotations',
  'metadata.labels',
  'metadata.creationTimestamp',
  'metadata.deletionTimestamp',
  'spec',
  'operation.sync',
  'status.summary',
  'status.sync.status',
  'status.sync.revision',
  'status.sync.revisions',
  'status.health',
  'status.operationState.phase',
  'status.operationState.message',
  'status.operationState.startedAt',
  'status.operationState.finishedAt',
];
const fieldsBelow = (prefix: string, ...others: string[]): Query => ({
  fields: [...others, ...FIELDS.map((field) => `${prefix}.${field}`)].join(','),
});

const applicationStore = new Store<Listed<Application>>({ items: new Map(), isLoaded: false });

async function* openApplications(signal: AbortSignal): AsyncGenerator<ListMessage<Application>> {
  const list = await api.get<ApplicationList>('/v1/applications', {
    query: fieldsBelow('items', 'metadata.resourceVersion'),
    signal,
  });
  yield { list: list.items };
  const events = api.stream<ApplicationWatchEvent>('/v1/stream/applications', {
    query: {
      ...fieldsBelow('result.application', 'result.type'),
      resourceVersion: list.metadata.resourceVersion,
    },
    signal,
  });
  for await (const { type, application } of events) yield { change: { type, object: application } };
}

/** All applications, kept up to date while the view exists. */
export const useApplications = (): Listed<Application> & { error: unknown } =>
  useListed(applicationStore, openApplications);

/** Shows a change at once, before the server confirms it. Returns a function that takes it back. */
export function showChange(key: string, change: (application: Application) => Application): () => void {
  const before = applicationStore.value.items.get(key);
  if (!before) return () => undefined;
  const after = change(before);
  const put = (from: Application, to: Application): void =>
    applicationStore.update((current) =>
      // What the server has sent in the meantime is newer than this guess.
      current.items.get(key) === from ? { ...current, items: new Map(current.items).set(key, to) } : current,
    );
  put(before, after);
  return () => put(after, before);
}

const setStore = new Store<Listed<ApplicationSet>>({ items: new Map(), isLoaded: false });

async function* openSets(signal: AbortSignal): AsyncGenerator<ListMessage<ApplicationSet>> {
  const list = await api.get<ApplicationSetList>('/v1/applicationsets', { signal });
  yield { list: list.items };
  const events = api.stream<ApplicationSetWatchEvent>('/v1/stream/applicationsets', {
    query: { resourceVersion: list.metadata?.resourceVersion },
    signal,
  });
  for await (const { type, applicationSet } of events) yield { change: { type, object: applicationSet } };
}

/** All sets of applications, kept up to date while the view exists. */
export const useApplicationSets = (): Listed<ApplicationSet> & { error: unknown } =>
  useListed(setStore, openSets);
